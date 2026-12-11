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
// No long-lived broker unless a test sets its socket path.
const socket = vi.hoisted(() => ({
  path: null as string | null,
  reply: { kind: "unavailable" } as unknown,
  calls: 0,
}));

vi.mock("./broker-socket", () => ({
  BROKER_SOCKET_MAX_TIMEOUT_MS: 120_000,
  brokerSocketPath: () => socket.path,
  callBrokerSocket: async () => {
    socket.calls++;
    return socket.reply;
  },
}));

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

import {
  CLOUDPANEL_BROKER_PROTOCOL_VERSION,
  getDurableOperationStatus,
  runStorageHygiene,
} from "./live-client";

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
        data: {
          operationId: request.operationId,
          siteId: "site-1",
          status: "running",
        },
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

describe("long-lived broker routing", () => {
  const running = JSON.stringify({
    ok: true,
    data: {
      operationId: request.operationId,
      siteId: "site-1",
      status: "running",
    },
  });
  const answer = (output: string) => {
    const child = lastChild();
    child.stdout.end(output);
    child.stderr.end();
    child.emit("exit", 0, null);
  };

  afterEach(() => {
    socket.path = null;
    socket.reply = { kind: "unavailable" };
    socket.calls = 0;
    mocks.children.length = 0;
  });

  it("answers from the long-lived broker when its socket is there", async () => {
    socket.path = "/run/panelavo-broker/broker.sock";
    socket.reply = { kind: "reply", code: 0, output: running, overflow: false };
    await expect(getDurableOperationStatus(request)).resolves.toMatchObject({
      status: "running",
    });
    expect(socket.calls).toBe(1);
    expect(mocks.children).toHaveLength(0);
  });

  it("falls back to the one-shot broker when nothing reached the socket", async () => {
    socket.path = "/run/panelavo-broker/broker.sock";
    const pending = getDurableOperationStatus(request);
    await vi.waitFor(() => expect(mocks.children).toHaveLength(1));
    answer(running);
    await expect(pending).resolves.toMatchObject({ status: "running" });
  });

  it("falls back when an older long-lived broker refuses the protocol", async () => {
    socket.path = "/run/panelavo-broker/broker.sock";
    socket.reply = {
      kind: "reply",
      code: 2,
      output: '{"ok":false,"code":"BROKER_PROTOCOL_MISMATCH"}',
      overflow: false,
    };
    const pending = getDurableOperationStatus(request);
    await vi.waitFor(() => expect(mocks.children).toHaveLength(1));
    answer(running);
    await expect(pending).resolves.toMatchObject({ status: "running" });
  });

  it("never repeats a call the long-lived broker failed or timed out", async () => {
    socket.path = "/run/panelavo-broker/broker.sock";
    socket.reply = { kind: "reply", code: 1, output: "", overflow: false };
    await expect(getDurableOperationStatus(request)).rejects.toMatchObject({
      code: "CLOUDPANEL_UNAVAILABLE",
    });
    socket.reply = { kind: "timeout" };
    await expect(getDurableOperationStatus(request)).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
    });
    expect(mocks.children).toHaveLength(0);
  });

  it("keeps calls longer than two minutes on the one-shot broker", async () => {
    socket.path = "/run/panelavo-broker/broker.sock";
    socket.reply = {
      kind: "reply",
      code: 0,
      output: JSON.stringify({
        ok: true,
        data: {
          protocolVersion: CLOUDPANEL_BROKER_PROTOCOL_VERSION,
          privileged: true,
          cloudPanelAvailable: true,
          directClpctlDenied: true,
        },
      }),
      overflow: false,
    };
    const pending = runStorageHygiene();
    await vi.waitFor(() => expect(mocks.children).toHaveLength(1));
    // Only the health check used the socket.
    expect(socket.calls).toBe(1);
    answer(
      JSON.stringify({
        ok: true,
        data: {
          checkedAt: "now",
          availableBytes: 1,
          requiredAvailableBytes: 1,
          blocked: false,
        },
      }),
    );
    await expect(pending).resolves.toMatchObject({ blocked: false });
  });
});
