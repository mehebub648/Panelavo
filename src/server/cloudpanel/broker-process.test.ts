import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: () => boolean;
};

const mocks = vi.hoisted(() => ({ children: [] as unknown[] }));

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.pid = 4242;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    // Mirror Node: "close" fires only after the process exited and both
    // output pipes have closed.
    let open = 2;
    let exited: [number | null, NodeJS.Signals | null] | undefined;
    const maybeClose = () => {
      if (open === 0 && exited) child.emit("close", ...exited);
    };
    for (const stream of [child.stdout, child.stderr])
      stream.on("close", () => {
        open--;
        maybeClose();
      });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      child.exitCode = code;
      exited = [code, signal];
      maybeClose();
    });
    mocks.children.push(child);
    return child;
  }),
}));

import { getDurableOperationStatus } from "./live-client";

const request = {
  username: "owner",
  domain: "site.test",
  operationId: "11111111-1111-4111-8111-111111111111",
};

function lastChild() {
  return mocks.children.at(-1) as FakeChild;
}

describe("privileged broker process handling", () => {
  afterEach(() => {
    vi.useRealTimers();
    mocks.children.length = 0;
  });

  it("settles after exit when a descendant keeps the output pipes open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = getDurableOperationStatus(request);
    const child = lastChild();
    child.stdout.write(
      JSON.stringify({
        ok: true,
        data: { operationId: request.operationId, siteId: "site-1", status: "running" },
      }),
    );
    // The broker exits, but its pipes stay open (held by an escaped child).
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ status: "running" });
  });

  it("reports output beyond the size limit instead of invalid data", async () => {
    const pending = getDurableOperationStatus(request);
    const child = lastChild();
    const chunk = "x".repeat(1_000_000);
    for (let index = 0; index < 6; index++) child.stdout.write(chunk);
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", 0, null);
    await expect(pending).rejects.toMatchObject({
      message: expect.stringContaining("exceeded the 5 MB limit"),
    });
  });
});
