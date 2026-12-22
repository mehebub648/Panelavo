import { resolve4, resolve6 } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { AppError } from "@/server/cloudpanel/errors";

const MAX_RESPONSE_BYTES = 64 * 1024;
// The only requests posted to a public origin: the panel-address proof and the
// signed website description sent to the panel that will receive the website.
const POST_PATHS = new Set(["/api/panel-address/proof", "/api/site-moves/offer"]);

function publicIpv4(address: string) {
  const octets = address.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  )
    return false;
  const [a, b, c] = octets;
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
    return false;
  return true;
}

function publicIpv6(address: string) {
  const value = address.toLowerCase();
  if (value === "::" || value === "::1") return false;
  if (value.startsWith("::ffff:")) return publicIpv4(value.slice(7));
  return !(
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    /^fe[89ab]/.test(value) ||
    value.startsWith("ff") ||
    value.startsWith("2001:db8:")
  );
}

/** Globally routable unicast only: no private, loopback, link-local, CGNAT, multicast or documentation ranges. */
export function isPublicAddress(address: string) {
  const family = isIP(address);
  return family === 4
    ? publicIpv4(address)
    : family === 6
      ? publicIpv6(address)
      : false;
}

/** A canonical `https://<dns name>` origin on port 443, or an error. */
export function parsePublicOrigin(input: string) {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new AppError(
      "INVALID_REQUEST",
      "Enter a valid public Panelavo HTTPS address.",
      400,
    );
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !url.hostname.includes(".") ||
    isIP(url.hostname) !== 0
  )
    throw new AppError(
      "INVALID_REQUEST",
      "Use a public HTTPS address on port 443.",
      400,
    );
  return `https://${url.hostname.toLowerCase()}`;
}

export async function resolvePublicOrigin(origin: string) {
  const url = new URL(parsePublicOrigin(origin));
  if (isIP(url.hostname))
    throw new AppError(
      "INVALID_REQUEST",
      "The address must use a DNS hostname with a valid TLS certificate.",
      400,
    );
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const [ipv4, ipv6] = await Promise.race([
    Promise.all([
      resolve4(url.hostname).catch(() => []),
      resolve6(url.hostname).catch(() => []),
    ]),
    new Promise<never>((_, reject) => {
      dnsTimer = setTimeout(
        () =>
          reject(
            new AppError(
              "REMOTE_ERROR",
              "The panel DNS lookup timed out.",
              502,
            ),
          ),
        5000,
      );
    }),
  ]).finally(() => clearTimeout(dnsTimer));
  const addresses = [
    ...ipv4.map((address) => ({ address, family: 4 as const })),
    ...ipv6.map((address) => ({ address, family: 6 as const })),
  ];
  if (
    !addresses.length ||
    addresses.some((entry) => !isPublicAddress(entry.address))
  )
    throw new AppError(
      "FORBIDDEN",
      "The address does not resolve exclusively to public internet addresses.",
      403,
    );
  return { url, addresses };
}

export async function postPublicJson<T>(
  origin: string,
  path: string,
  body: unknown,
  timeoutMs = 15_000,
): Promise<T> {
  if (!POST_PATHS.has(path))
    throw new AppError(
      "INVALID_REQUEST",
      "The endpoint is not allowed.",
      400,
    );
  const { url, addresses } = await resolvePublicOrigin(origin);
  const selected = addresses[0];
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  if (payload.length > 8 * 1024 * 1024)
    throw new AppError(
      "INVALID_REQUEST",
      "The request is too large.",
      413,
    );
  return new Promise<T>((resolve, reject) => {
    const request = httpsRequest(
      {
        protocol: "https:",
        hostname: url.hostname,
        port: 443,
        path,
        method: "POST",
        servername: url.hostname,
        family: selected.family,
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
          "user-agent": "Panelavo/1",
        },
        lookup: (_hostname, options, callback) => {
          // Node 20+ can request all answers during family auto-selection.
          // Always return the documented shape, while pinning only validated IPs.
          if (options.all) callback(null, [selected]);
          else callback(null, selected.address, selected.family);
        },
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(
              new Error("The response was too large."),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          clearTimeout(deadline);
          const text = Buffer.concat(chunks).toString("utf8");
          if (
            !response.statusCode ||
            response.statusCode < 200 ||
            response.statusCode >= 300
          ) {
            reject(
              new AppError(
                "REMOTE_ERROR",
                `The remote panel rejected the request (${response.statusCode ?? "unknown"}).`,
                502,
              ),
            );
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(
              new AppError(
                "REMOTE_ERROR",
                "The remote panel returned an invalid response.",
                502,
              ),
            );
          }
        });
        response.on("aborted", () =>
          request.destroy(new Error("The remote panel closed the response.")),
        );
        response.on("error", reject);
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error("The remote panel timed out.")),
      timeoutMs,
    );
    deadline.unref?.();
    request.on("close", () => clearTimeout(deadline));
    request.on("timeout", () =>
      request.destroy(new Error("The remote panel timed out.")),
    );
    request.on("error", (error) => {
      clearTimeout(deadline);
      reject(
        new AppError(
          "REMOTE_ERROR",
          error.message || "The remote panel could not be reached.",
          502,
        ),
      );
    });
    request.end(payload);
  });
}

/** Reads one small JSON document from a public HTTPS address. Redirects are refused. */
export async function getPublicJson(
  address: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ body: unknown; cacheControl: string }> {
  const target = new URL(address);
  const { url, addresses } = await resolvePublicOrigin(target.origin);
  // Ordinary global IPv6 only: no mapped, translation or tunnel ranges.
  const selected = addresses.find(
    ({ address: ip, family }) =>
      family === 4 || (/^[23][0-9a-f]{3}:/i.test(ip) && !/^200[12]:/i.test(ip)),
  );
  const failed = (message: string) =>
    new AppError("REMOTE_ERROR", message, 502);
  if (!selected) throw failed("The app's identity address is not reachable.");
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: target.pathname,
        method: "GET",
        agent: false,
        headers: { accept: "application/json", "user-agent": "Panelavo/1" },
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [selected]);
          else callback(null, selected.address, selected.family);
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          request.destroy();
          reject(failed("The app's identity document could not be read."));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            request.destroy();
            reject(failed("The app's identity document is too large."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", () =>
          reject(failed("The app's identity document could not be read.")),
        );
        response.on("end", () => {
          try {
            resolve({
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              cacheControl: response.headers["cache-control"] ?? "",
            });
          } catch {
            reject(failed("The app's identity document is not valid JSON."));
          }
        });
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error("timeout")),
      timeoutMs,
    );
    request.on("close", () => clearTimeout(deadline));
    request.on("error", () =>
      reject(failed("The app's identity address did not respond.")),
    );
    request.end();
  });
}
