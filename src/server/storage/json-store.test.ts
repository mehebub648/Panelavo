import {
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jsonStore } from "./json-store";

describe("jsonStore", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-json-store-"));
    process.env.PANEL_DATA_DIR = directory;
  });

  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });

  it("round-trips normalized values and falls back for invalid JSON", async () => {
    const store = jsonStore(
      "settings.json",
      () => ({ count: 0 }),
      (value) => ({ count: Number((value as { count?: unknown }).count) }),
    );

    await store.save({ count: 4 });
    expect(await store.load()).toEqual({ count: 4 });

    await writeFile(join(directory, "settings.json"), "not json", "utf8");
    expect(await store.load()).toEqual({ count: 0 });
  });

  it("reuses unchanged file text but sees external same-size rewrites", async () => {
    const store = jsonStore("cache.json", () => ({ value: "" }));
    await store.save({ value: "aaaa" });
    const first = await store.load();
    first.value = "mutated by a caller";
    expect(await store.load()).toEqual({ value: "aaaa" });

    // An external tool replaces the file atomically with same-size content.
    const path = join(directory, "cache.json");
    await writeFile(`${path}.ext`, JSON.stringify({ value: "bbbb" }), "utf8");
    await rename(`${path}.ext`, path);
    expect(await store.load()).toEqual({ value: "bbbb" });

    await rm(path);
    expect(await store.load()).toEqual({ value: "" });
  });

  it("publishes only complete files when saves overlap", async () => {
    const store = jsonStore("state.json", () => ({ value: -1 }));
    await Promise.all(
      Array.from({ length: 12 }, (_, value) => store.save({ value })),
    );

    const persisted = JSON.parse(
      await readFile(join(directory, "state.json"), "utf8"),
    ) as { value: number };
    expect(persisted.value).toBeGreaterThanOrEqual(0);
    expect(persisted.value).toBeLessThan(12);
    expect(
      (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("serializes the entire read-change-write transaction", async () => {
    const store = jsonStore("counts.json", () => ({ count: 0 }));
    await Promise.all(
      Array.from({ length: 24 }, () =>
        store.mutate(async (value) => {
          await Promise.resolve();
          value.count++;
        }),
      ),
    );
    expect(await store.load()).toEqual({ count: 24 });
  });

  it("preserves state when a transaction fails and permits later mutations", async () => {
    const store = jsonStore("counts.json", () => ({ count: 0 }));
    await store.save({ count: 7 });
    await expect(
      store.mutate((value) => {
        value.count = 0;
        throw new Error("refuse");
      }),
    ).rejects.toThrow("refuse");
    await store.mutate((value) => {
      value.count++;
    });
    expect(await store.load()).toEqual({ count: 8 });
  });

  it("leaves the file alone when a transaction changes nothing", async () => {
    const store = jsonStore("steady.json", () => ({ count: 0 }));
    await store.save({ count: 1 });
    const path = join(directory, "steady.json");
    const before = await stat(path, { bigint: true });
    expect(await store.mutate((value) => value.count)).toBe(1);
    const after = await stat(path, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);

    await store.mutate((value) => {
      value.count++;
    });
    expect(await store.load()).toEqual({ count: 2 });
  });

  it("still creates a missing file on its first transaction", async () => {
    const store = jsonStore("created.json", () => ({ count: 0 }));
    await store.mutate(() => undefined);
    expect(
      JSON.parse(await readFile(join(directory, "created.json"), "utf8")),
    ).toEqual({ count: 0 });
  });

  it("serializes separate store copies of one file", async () => {
    // Next.js gives the instrumentation bundle its own module copies, so two
    // store objects can point at the same file in one process.
    const first = jsonStore("shared.json", () => ({ count: 0 }));
    const second = jsonStore("shared.json", () => ({ count: 0 }));
    await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        (index % 2 ? first : second).mutate(async (value) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          value.count++;
        }),
      ),
    );
    expect(await second.load()).toEqual({ count: 24 });
  });

  it("settles once every queued write has finished", async () => {
    const store = jsonStore("settle.json", () => ({ count: 0 }));
    void store.mutate(async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      value.count = 5;
    });
    await store.settled();
    expect(await store.load()).toEqual({ count: 5 });
  });
});
