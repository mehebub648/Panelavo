import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { DnsOriginStatus } from "@/server/network/dns-origin";
import { isPublicAddress } from "@/server/network/public-origin";
import { moveStore } from "./store";

const PROBE_TIMEOUT_MS = 10_000;
const GENERATED_ADDRESS = /^site-\d+\.(?:\d{1,3}\.){4}/;

/** Whether the server at `address` passes the requests of a certificate check for `name` on to this one. */
function isForwarded(name: string, address: string, secure = false) {
  return new Promise<boolean>((resolve) => {
    const request = (secure ? https : http).get(
      {
        host: address,
        path: `/.well-known/acme-challenge/panelavo-${randomBytes(8).toString("hex")}`,
        headers: { host: name },
        agent: false,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        // Let's Encrypt does not check the certificate behind a redirect either.
        ...(secure ? { servername: name, rejectUnauthorized: false } : {}),
      },
      (response) => {
        response.resume();
        // scripts/site-move/source.php adds this header when it forwards.
        if (response.headers["x-panelavo-moved"] === "1") return resolve(true);
        if (!secure && response.headers.location?.startsWith(`https://${name}/`))
          return void isForwarded(name, address, true).then(resolve);
        resolve(false);
      },
    );
    request.on("error", () => resolve(false));
  });
}

/**
 * Names of a website that moved here may still lead to its old server, which
 * passes everything on, so a certificate can be issued for them. Asked every
 * time, because one name that leads nowhere makes the whole certificate fail.
 */
export async function withForwardedNames(
  domain: string,
  statuses: DnsOriginStatus[],
): Promise<DnsOriginStatus[]> {
  const waiting = statuses.filter((status) => !status.pointed);
  if (!waiting.length) return statuses;
  const website = (await moveStore.load()).incoming
    .filter((move) => !move.released)
    .flatMap((move) => move.websites ?? [])
    .find((item) => item.domain === domain);
  if (!website) return statuses;
  const forwarded = new Set<string>();
  await Promise.all(
    waiting.map(async ({ name, publicIps }) => {
      // An address with the IP of an earlier server never leads here, so a
      // certificate with it could not be renewed once that copy is deleted.
      if (
        name !== domain &&
        (name === website.oldDomain || GENERATED_ADDRESS.test(name))
      )
        return;
      const address = publicIps.find(isPublicAddress);
      if (address && (await isForwarded(name, address))) forwarded.add(name);
    }),
  );
  return statuses.map((status) =>
    forwarded.has(status.name) ? { ...status, pointed: true } : status,
  );
}
