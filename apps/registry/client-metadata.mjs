import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { resolvePanel } from "./cloud-remote.mjs";

// Client ID Metadata Documents: an AI app identifies itself with an HTTPS
// address instead of registering. Keep the rules in step with the panel's
// src/server/mcp/client-metadata.ts.
const MAX_BYTES = 10 * 1024;
const TIMEOUT_MS = 5_000;
const MIN_CACHE_MS = 5 * 60_000;
const MAX_CACHE_MS = 24 * 60 * 60_000;
const MAX_CACHED = 200;

export function isMetadataClientId(value) {
  if (typeof value !== "string" || !value.startsWith("https://") || value.length > 1024) return false;
  try {
    const url = new URL(value);
    return url.href === value && url.pathname !== "/" && !url.port && !url.username && !url.password && !url.search && !url.hash && url.hostname.includes(".") && !isIP(url.hostname);
  } catch { return false; }
}

const list = (value) => Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every((item) => typeof item === "string" && item.length <= 2_048);

export function parseClientMetadata(id, document, redirectUri) {
  if (!document || typeof document !== "object" || Array.isArray(document) || document.client_id !== id) return null;
  if (document.client_secret !== undefined || document.client_secret_expires_at !== undefined) return null;
  const clientName = typeof document.client_name === "string" ? document.client_name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100) : "";
  // ChatGPT prefers a signed assertion and lists "none" as an alternative.
  const methods = [document.token_endpoint_auth_method ?? "none", ...(Array.isArray(document.token_endpoint_auth_methods_supported) ? document.token_endpoint_auth_methods_supported : [])];
  if (!clientName || !methods.includes("none") || !list(document.redirect_uris)) return null;
  if (document.grant_types !== undefined && !(list(document.grant_types) && document.grant_types.includes("authorization_code"))) return null;
  if (document.response_types !== undefined && !(list(document.response_types) && document.response_types.includes("code"))) return null;
  const redirectUris = document.redirect_uris.map(redirectUri);
  return redirectUris.every(Boolean) ? { id, clientName, redirectUris, host: new URL(id).hostname } : null;
}

export async function readClientDocument(id, resolver = lookup) {
  const target = new URL(id);
  const { url, address } = await resolvePanel(target.origin, resolver);
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: url.hostname, servername: url.hostname, port: 443, path: target.pathname, method: "GET", agent: false,
      headers: { accept: "application/json", "user-agent": "Panelavo/1" },
      lookup: (_host, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family),
    }, (response) => {
      // Redirects are refused: the address itself is the identity.
      if (response.statusCode !== 200) { response.resume(); request.destroy(); reject(new Error("unreadable")); return; }
      const chunks = []; let size = 0;
      response.on("data", (chunk) => { size += chunk.length; if (size > MAX_BYTES) { request.destroy(); reject(new Error("too large")); } else chunks.push(chunk); });
      response.on("error", reject);
      response.on("end", () => { try { resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf8")), cacheControl: response.headers["cache-control"] ?? "" }); } catch (error) { reject(error); } });
    });
    const deadline = setTimeout(() => request.destroy(new Error("timeout")), TIMEOUT_MS);
    request.on("close", () => clearTimeout(deadline));
    request.on("error", reject);
    request.end();
  });
}

/** Returns a client, or null when its document is missing or unusable. Failures are never cached. */
export function createClientMetadata({ read = readClientDocument, redirectUri }) {
  const cache = new Map();
  return async (id) => {
    const now = Date.now(), known = cache.get(id);
    if (known && known.expiresAt > now) return known.client;
    let document;
    try { document = await read(id); } catch { return null; }
    const client = parseClientMetadata(id, document.body, redirectUri);
    if (!client) return null;
    const age = Number(/max-age=(\d{1,9})/i.exec(document.cacheControl ?? "")?.[1] ?? 0) * 1000;
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
    cache.set(id, { client, expiresAt: now + Math.min(Math.max(age, MIN_CACHE_MS), MAX_CACHE_MS) });
    return client;
  };
}
