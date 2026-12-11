import { describe, expect, it } from "vitest";
import {
  LOG_VIEW_LIMIT,
  appendChunk,
  chunkFromRead,
  matchingLines,
  prependChunk,
  stripAnsi,
  viewFromChunk,
  type LogChunk,
} from "./log-buffer";

const chunk = (overrides: Partial<LogChunk>): LogChunk => ({
  name: "nginx/access.log",
  size: 300,
  inode: 7,
  start: 200,
  end: 300,
  content: "b\n",
  ...overrides,
});

describe("log viewer buffer", () => {
  it("appends a follow read that continues the loaded text", () => {
    const view = viewFromChunk(chunk({ content: "one\n" }));
    const next = appendChunk(
      view,
      chunk({ start: 300, end: 310, size: 310, content: "two\n" }),
    );
    expect(next).toMatchObject({
      start: 200,
      end: 310,
      size: 310,
      text: "one\ntwo\n",
    });
  });

  it("starts over after a rotation, a reset or a skipped follow read", () => {
    const view = viewFromChunk(chunk({ content: "old\n" }));
    expect(
      appendChunk(
        view,
        chunk({ start: 0, end: 4, size: 4, content: "new\n", reset: true }),
      ).text,
    ).toBe("new\n");
    const skipped = appendChunk(
      view,
      chunk({
        start: 9000,
        end: 9010,
        size: 9010,
        content: "late\n",
        skipped: true,
      }),
    );
    expect(skipped).toMatchObject({
      start: 9000,
      text: "late\n",
      skipped: true,
    });
    expect(
      appendChunk(view, chunk({ start: 305, end: 310, content: "gap\n" })).text,
    ).toBe("gap\n");
  });

  it("prepends an earlier read that ends where the loaded text starts", () => {
    const view = viewFromChunk(chunk({ content: "newer\n" }));
    expect(
      prependChunk(view, chunk({ start: 120, end: 200, content: "older\n" })),
    ).toMatchObject({ start: 120, end: 300, text: "older\nnewer\n" });
    expect(
      prependChunk(view, chunk({ start: 0, end: 50, content: "other\n" })).text,
    ).toBe("other\n");
  });

  it("keeps only the newest whole lines past the view limit", () => {
    const line = "x".repeat(99) + "\n";
    const loaded = line.repeat(Math.floor(LOG_VIEW_LIMIT / line.length));
    const view = viewFromChunk(
      chunk({ start: 0, end: loaded.length, content: loaded }),
    );
    const next = appendChunk(
      view,
      chunk({
        start: loaded.length,
        end: loaded.length + 1000,
        content: line.repeat(10),
      }),
    );
    expect(next.text.length).toBeLessThanOrEqual(LOG_VIEW_LIMIT);
    expect(next.text.startsWith("x")).toBe(true);
    expect(next.start).toBe(next.end - next.text.length);
  });

  it("turns a read from an older server into a whole view without positions", () => {
    const view = viewFromChunk(
      chunkFromRead({
        name: "error.log",
        content: "\u00e9\n",
        truncated: true,
      }),
    );
    expect(view).toMatchObject({
      start: 0,
      end: 3,
      size: 3,
      legacy: true,
      truncated: true,
    });
    const current = chunk({});
    expect(chunkFromRead(current)).toBe(current);
  });

  it("strips terminal codes and filters lines without case", () => {
    expect(stripAnsi("\u001b[32mready\u001b[39m on :3000")).toBe(
      "ready on :3000",
    );
    expect(matchingLines("GET /\nPOST /login\nget /health", "get")).toEqual({
      text: "GET /\nget /health",
      count: 2,
    });
  });
});
