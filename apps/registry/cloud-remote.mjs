import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { isPublicIp } from "./location.mjs";

const PATHS = new Set(["/mcp", "/oauth/register", "/oauth/token", "/oauth/revoke"]);
const MAX_BYTES = 8 * 1024 * 1024;

export class ServerAuthorizationError extends Error {
  constructor() {
    super("This server needs fresh authorization. Reconnect it in Panelavo Cloud and approve access on the server.");
    this.status = 401;
  }
}

export function panelOrigin(value) {
  if (typeof value !== "string" || value.length > 2048) throw new Error("Enter the HTTPS address of your Panelavo panel.");
  const url = new URL(value.trim());
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash || url.pathname !== "/" || isIP(url.hostname) || !url.hostname.includes(".")) throw new Error("Use your Panelavo HTTPS domain on its normal port, without a path.");
  return url.origin;
}

export async function resolvePanel(origin, resolver = lookup) {
  const url = new URL(panelOrigin(origin));
  const addresses = await resolver(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address) || /^200[12]:/i.test(address))) throw new Error("The panel must resolve exclusively to public internet addresses.");
  return { url, address: addresses.find((item) => item.family === 4) ?? addresses[0] };
}

export async function panelFetch(input, init) {
  const incomingRequest = new Request(input, init);
  const target = new URL(incomingRequest.url);
  if (!PATHS.has(target.pathname) || target.search || target.hash) throw new Error("This is not an allowed Panelavo connection endpoint.");
  const { url, address } = await resolvePanel(target.origin);
  const payload = incomingRequest.body ? Buffer.from(await incomingRequest.arrayBuffer()) : undefined;
  if (payload && payload.length > MAX_BYTES) throw new Error("The request is too large.");
  if (incomingRequest.signal.aborted) throw new Error("The request was cancelled.");
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest({
      hostname: url.hostname, servername: url.hostname, port: 443,
      path: target.pathname, method: incomingRequest.method, agent: false,
      headers: Object.fromEntries(incomingRequest.headers),
      lookup: (_host, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family),
    }, (response) => {
      const status = response.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        response.resume();
        reject(new Error("Use the panel's canonical HTTPS address. Connection redirects are refused."));
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      let bytes = 0;
      let ended = false;
      const body = new ReadableStream({
        start(controller) {
          response.on("data", (chunk) => {
            if (ended) return;
            bytes += chunk.length;
            if (bytes > MAX_BYTES) outgoing.destroy(new Error("The panel response is too large."));
            else controller.enqueue(chunk);
          });
          response.on("end", () => { if (!ended) { ended = true; controller.close(); } });
          response.on("error", (error) => { if (!ended) { ended = true; controller.error(error); } });
        },
        cancel() { ended = true; outgoing.destroy(); },
      });
      if ([204, 205, 304].includes(status)) response.resume();
      resolve(new Response([204, 205, 304].includes(status) ? null : body, { status, headers }));
    });
    const timer = setTimeout(() => outgoing.destroy(new Error("The panel did not respond in time. Check its panel before repeating an action.")), target.pathname === "/mcp" ? 30 * 60_000 : 20_000);
    const abort = () => outgoing.destroy(new Error("The request was cancelled."));
    incomingRequest.signal.addEventListener("abort", abort, { once: true });
    outgoing.on("close", () => { clearTimeout(timer); incomingRequest.signal.removeEventListener("abort", abort); });
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}

// One unauthenticated read of the panel's public health address. Returns its HTTP status.
async function readHealth(origin) {
  const { url, address } = await resolvePanel(origin);
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest({
      hostname: url.hostname, servername: url.hostname, port: 443, path: "/api/health/live", method: "GET", agent: false,
      headers: { accept: "application/json" },
      lookup: (_host, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family),
    }, (response) => { resolve(response.statusCode ?? 502); response.destroy(); });
    const timer = setTimeout(() => outgoing.destroy(new Error("The server did not answer in time.")), 6_000);
    outgoing.on("close", () => clearTimeout(timer));
    outgoing.on("error", reject);
    outgoing.end();
  });
}

// online: the panel answered. panel_down: the server answers, its panel does not. offline: no answer twice.
export async function probePanel(origin, read = readHealth) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const status = await read(origin);
      return status === 404 || status >= 500 ? "panel_down" : "online";
    } catch (error) {
      if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String(error?.code ?? ""))) return "certificate";
      if (attempt) return "offline";
    }
  }
}

async function panelJson(fetchPanel, origin, path, value, form = false) {
  const response = await fetchPanel(`${origin}${path}`, {
    method: "POST", headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json" },
    body: form ? new URLSearchParams(value).toString() : JSON.stringify(value),
  });
  if (!response.ok) {
    if (path === "/oauth/token" && value.grant_type === "refresh_token" && [400, 401].includes(response.status)) {
      const error = await response.json().catch(() => null);
      if (["invalid_client", "invalid_grant"].includes(error?.error)) throw new ServerAuthorizationError();
    } else {
      await response.body?.cancel();
    }
    throw new Error(`The panel rejected this connection (${response.status}). Reconnect from your account.`);
  }
  return response.json();
}

const ACCESS_SCOPE = "panelavo:access";
const ADMIN_SCOPE = "panelavo:server-admin";

function exactScope(value, administration) {
  if (typeof value !== "string") return false;
  const scopes = value.trim().split(/\s+/).filter(Boolean);
  const expected = administration ? [ACCESS_SCOPE, ADMIN_SCOPE] : [ACCESS_SCOPE];
  return scopes.length === expected.length && new Set(scopes).size === scopes.length && expected.every((scope) => scopes.includes(scope));
}

export function requestedScope({ administration = false } = {}) {
  return administration === true ? `${ACCESS_SCOPE} ${ADMIN_SCOPE}` : ACCESS_SCOPE;
}

export function readTokens(value, { administration = false } = {}) {
  if (!value || typeof value.access_token !== "string" || !value.access_token || value.access_token.length > 4096 || typeof value.refresh_token !== "string" || !value.refresh_token || value.refresh_token.length > 4096 || String(value.token_type).toLowerCase() !== "bearer" || !Number.isInteger(value.expires_in) || value.expires_in <= 0 || value.expires_in > 86400 || !exactScope(value.scope, administration === true)) throw new Error("The panel returned an invalid authorization response.");
  return { accessToken: value.access_token, refreshToken: value.refresh_token, expiresAt: Date.now() + value.expires_in * 1000 };
}

export function registrationRequest(callback, { administration = false } = {}) {
  return { client_name: "Panelavo Cloud", redirect_uris: [callback], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: requestedScope({ administration }) };
}

export function createRemotePanel(fetchPanel = panelFetch) {
  return {
    async register(origin, callback, options) {
      const result = await panelJson(fetchPanel, origin, "/oauth/register", registrationRequest(callback, options));
      if (typeof result.client_id !== "string" || !result.client_id || result.client_id.length > 256) throw new Error("The panel could not create this connection.");
      return result.client_id;
    },
    async exchange(origin, values, options) { return readTokens(await panelJson(fetchPanel, origin, "/oauth/token", values, true), options); },
    async revoke(origin, values) { await panelJson(fetchPanel, origin, "/oauth/revoke", values, true).catch(() => undefined); },
    probe: (origin) => probePanel(origin),
    async withClient(connection, credentials, work, elicit) {
      const client = new Client({ name: "Panelavo Cloud", version: "0.1.188" }, { capabilities: elicit ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode: "auto" } });
      if (elicit) client.setRequestHandler("elicitation/create", (request) => elicit(request.params));
      const transport = new StreamableHTTPClientTransport(new URL(`${connection.origin}/mcp`), {
        authProvider: {
          token: async () => credentials.accessToken,
          onUnauthorized: async ({ response }) => {
            await response.body?.cancel().catch(() => undefined);
            throw new ServerAuthorizationError();
          },
        }, fetch: fetchPanel,
        reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
      });
      try { await client.connect(transport, { timeout: 20_000 }); return await work(client); }
      finally { await transport.terminateSession().catch(() => undefined); await client.close(); }
    },
  };
}

export const remotePanel = createRemotePanel();
