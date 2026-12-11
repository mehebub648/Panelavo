import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";

/** Socket of the long-lived root broker (`panelavo-broker.service`). */
export const BROKER_SOCKET_PATH = "/run/panelavo-broker/broker.sock";

/**
 * Calls with a longer limit, progress events or cancellation keep the one-shot
 * sudo broker: a long-lived broker worker cannot be stopped from here, and it
 * ends itself after 150 seconds.
 */
export const BROKER_SOCKET_MAX_TIMEOUT_MS = 120_000;

const EXIT_TRAILER = /\nPANELAVO_EXIT (\d{1,3})\n$/;

export type BrokerSocketReply =
  /** Nothing was sent: the caller may use the sudo broker instead. */
  | { kind: "unavailable" }
  | { kind: "timeout" }
  | { kind: "reply"; code: number; output: string; overflow: boolean };

/** The broker socket when it exists; never on Windows development machines. */
export function brokerSocketPath(): string | null {
  if (process.platform === "win32") return null;
  try {
    return existsSync(BROKER_SOCKET_PATH) ? BROKER_SOCKET_PATH : null;
  } catch {
    return null;
  }
}

/**
 * Sends one request to the long-lived broker and reads its reply. A worker
 * ends its reply with `PANELAVO_EXIT <status>`; a reply without one means the
 * worker died, which counts as a failed call.
 */
export function callBrokerSocket(
  path: string,
  payload: string,
  timeout: number,
  limit: number,
): Promise<BrokerSocketReply> {
  return new Promise((resolve) => {
    const decoder = new StringDecoder("utf8");
    const socket = createConnection({ path });
    let connected = false;
    let settled = false;
    let output = "";
    const finish = (reply: BrokerSocketReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeout);
    socket.on("connect", () => {
      connected = true;
      socket.end(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      output += decoder.write(chunk);
      if (output.length > limit)
        finish({ kind: "reply", code: 0, output: "", overflow: true });
    });
    // "close" always follows; it decides.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (!connected) return finish({ kind: "unavailable" });
      output += decoder.end();
      const trailer = EXIT_TRAILER.exec(output);
      finish(
        trailer
          ? {
              kind: "reply",
              code: Number(trailer[1]),
              output: output.slice(0, trailer.index),
              overflow: false,
            }
          : { kind: "reply", code: 1, output, overflow: false },
      );
    });
  });
}
