import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callBrokerSocket } from "./broker-socket";

const servers: Server[] = [];
const connections: Socket[] = [];
const folders: string[] = [];

function socketPath() {
  if (process.platform === "win32")
    return `\\\\.\\pipe\\panelavo-broker-test-${randomBytes(6).toString("hex")}`;
  const folder = mkdtempSync(path.join(tmpdir(), "panelavo-broker-"));
  folders.push(folder);
  return path.join(folder, "broker.sock");
}

/** A stand-in long-lived broker; `answer` runs once the request has arrived. */
async function broker(
  answer: (socket: Socket, request: string) => void,
  waitForEnd = false,
) {
  const where = socketPath();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    connections.push(socket);
    let request = "";
    socket.on("data", (chunk) => {
      request += chunk.toString("utf8");
      if (!waitForEnd && request.endsWith("}")) answer(socket, request);
    });
    socket.on("end", () => {
      if (waitForEnd) answer(socket, request);
    });
    socket.on("error", () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(where, resolve));
  return where;
}

afterEach(async () => {
  for (const socket of connections.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise((resolve) => server.close(resolve))),
  );
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

describe("long-lived broker socket", () => {
  it("returns the reply and the worker's exit status", async () => {
    const where = await broker((socket) =>
      socket.end('{"ok":true,"data":{"n":1}}\nPANELAVO_EXIT 0\n'),
    );
    await expect(
      callBrokerSocket(where, '{"action":"x"}', 5_000, 1_000),
    ).resolves.toEqual({
      kind: "reply",
      code: 0,
      output: '{"ok":true,"data":{"n":1}}',
      overflow: false,
    });
  });

  it("passes on a failing exit status", async () => {
    const where = await broker((socket) =>
      socket.end('{"ok":false,"code":"INVALID_REQUEST"}\nPANELAVO_EXIT 2\n'),
    );
    await expect(
      callBrokerSocket(where, "{}", 5_000, 1_000),
    ).resolves.toMatchObject({ kind: "reply", code: 2 });
  });

  it("treats a reply without an exit status as a failed call", async () => {
    const where = await broker((socket) => socket.end('{"ok":true}'));
    await expect(
      callBrokerSocket(where, "{}", 5_000, 1_000),
    ).resolves.toMatchObject({ kind: "reply", code: 1 });
  });

  it("reports a missing socket as unavailable, so nothing was sent", async () => {
    await expect(
      callBrokerSocket(socketPath(), "{}", 5_000, 1_000),
    ).resolves.toEqual({ kind: "unavailable" });
  });

  // Windows named pipes close on a half-close, so only POSIX sockets can wait.
  it.skipIf(process.platform === "win32")(
    "gives up after the time limit",
    async () => {
      const where = await broker(() => undefined);
      await expect(callBrokerSocket(where, "{}", 100, 1_000)).resolves.toEqual({
        kind: "timeout",
      });
    },
  );

  it("stops reading past the size limit", async () => {
    const where = await broker((socket) =>
      socket.end(`${"x".repeat(5_000)}\nPANELAVO_EXIT 0\n`),
    );
    await expect(
      callBrokerSocket(where, "{}", 5_000, 1_000),
    ).resolves.toMatchObject({ kind: "reply", overflow: true });
  });

  it.skipIf(process.platform === "win32")(
    "ends its request so the worker reads it to the end",
    async () => {
      const where = await broker((socket, request) => {
        socket.end(
          `${JSON.stringify({ ok: true, data: request })}\nPANELAVO_EXIT 0\n`,
        );
      }, true);
      const request = JSON.stringify({
        action: "x",
        body: "y".repeat(200_000),
      });
      const reply = await callBrokerSocket(where, request, 5_000, 1_000_000);
      expect(reply).toMatchObject({ kind: "reply", code: 0 });
      expect(reply.kind === "reply" && JSON.parse(reply.output).data).toBe(
        request,
      );
    },
  );
});
