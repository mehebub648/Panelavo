import { createServer } from "node:http";
import {
  createHmac,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { isIP } from "node:net";
import { RegistryStore } from "./store.mjs";
import * as registryViews from "./views.mjs";
import { createRegionLookup, isPublicIp } from "./location.mjs";
import { createCloudManagement, openCredentials, sealCredentials } from "./cloud-management.mjs";
import { createActivityStore } from "./activity-store.mjs";
import { createSsoProvider, safeSsoReturnPath } from "./sso.mjs";
import { createAccountPluginOAuth, safePluginReturnPath } from "./plugin-oauth.mjs";
import { createAccountPluginMcp } from "./plugin-mcp.mjs";
import { installationFeedbackSchema, submitFeedback } from "./feedback.mjs";
import { createNativeBrowserApprovals } from "./native-browser-approval.mjs";
import { createAccessPolicy, getPolicySetting, policyControlId } from "./access-policy.mjs";
import { createAccountSshController } from "./account-ssh.mjs";
import { openAccountSshKey, sealAccountSshKey } from "./account-ssh.mjs";
import { openSshPrivateKey, sealSshPrivateKey } from "./cloud-ssh.mjs";
import { keyringPathFor, loadRegistryKeyring } from "./keyring.mjs";
import { createMfaSetup, createRecoveryCodes, mfaSetupUri, openMfaSecret, verifyMfaCode } from "./mfa.mjs";
import QRCode from "qrcode";
import { createPasskeyRoutes } from "./passkeys.mjs";
import {
  hasStrongAuth,
  isValidPassword,
  isValidUsername,
  normalizeUsername,
  publicAccount,
  sanitizeConnection,
  sanitizeInstallation,
} from "./accounts.mjs";

const scrypt = promisify(scryptCallback);
const HERE = dirname(fileURLToPath(import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const INVITE = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const COOKIE_NAME = "__Host-registry_session";
const MAX_BODY = 16 * 1024;
const SESSION_AGE_SECONDS = 12 * 60 * 60;
const INVITE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RECENT_AUTH_SECONDS = 10 * 60;
const TRUST_COOKIE = "__Host-registry_trusted";
const TRUST_AGE_SECONDS = 90 * 24 * 60 * 60;
const SIGNIN_COOKIE = "__Host-registry_signin";
const SIGNIN_AGE_SECONDS = 10 * 60;
const RESET_CODE = /^[0-9a-f]{64}$/;
const PUBLIC_ASSETS = new Map([
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8", cache: 3600 }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8", cache: 3600 }],
  ["/favicon.ico", { file: "branding/favicon.ico", type: "image/x-icon", cache: 86400 }],
  ["/favicon.svg", { file: "branding/favicon.svg", type: "image/svg+xml; charset=utf-8", cache: 86400 }],
  ["/apple-touch-icon.png", { file: "branding/apple-touch-icon.png", type: "image/png", cache: 86400 }],
  ["/branding/favicon.svg", { file: "branding/favicon.svg", type: "image/svg+xml; charset=utf-8", cache: 86400 }],
  ["/branding/apple-touch-icon.png", { file: "branding/apple-touch-icon.png", type: "image/png", cache: 86400 }],
  ["/branding/icon-192.png", { file: "branding/icon-192.png", type: "image/png", cache: 86400 }],
  ["/branding/icon-512.png", { file: "branding/icon-512.png", type: "image/png", cache: 86400 }],
  ["/branding/social-preview.png", { file: "branding/social-preview.png", type: "image/png", cache: 86400 }],
  ["/site.webmanifest", { file: "site.webmanifest", type: "application/manifest+json; charset=utf-8", cache: 3600 }],
]);

const text = (value, limit) => (typeof value === "string" ? value.trim().slice(0, limit) : "");
const nowIso = () => new Date().toISOString();
const digest = (secret, value) => createHmac("sha256", secret).update(value).digest("hex");
const equal = (a, b) => {
  const left = Buffer.from(a ?? "");
  const right = Buffer.from(b ?? "");
  return left.length === right.length && timingSafeEqual(left, right);
};
function exactObject(value, keys) {
  const allowed = keys.map((key) => key.replace(/\?$/, ""));
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key)) &&
    keys.filter((key) => !key.endsWith("?")).every((key) => key in value);
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

// Several cookies can be set on one response (session, trusted browser, sign-in step).
function addCookie(res, name, value, maxAge) {
  const previous = res.getHeader("Set-Cookie");
  const list = Array.isArray(previous) ? previous : previous ? [String(previous)] : [];
  res.setHeader("Set-Cookie", [...list.filter((item) => !item.startsWith(`${name}=`)), `${name}=${value ? encodeURIComponent(value) : ""}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`]);
}

function setSessionCookie(res, value, maxAge = SESSION_AGE_SECONDS) {
  addCookie(res, COOKIE_NAME, value, maxAge);
}

// Signed, purpose-bound cookie values: the trusted-browser mark and the
// half-finished sign-in between the password and the second step.
function signValue(secret, purpose, value) {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${payload}.${digest(secret, `${purpose}:${payload}`)}`;
}

function readSigned(req, name, secret, purpose, currentTime) {
  const token = cookies(req)[name];
  if (!token) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra || !equal(digest(secret, `${purpose}:${payload}`), signature)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return value && typeof value.accountId === "string" && Number.isInteger(value.exp) && value.exp >= currentTime ? value : null;
  } catch { return null; }
}

// A browser that finished a second step once skips it at later password sign-ins.
// It is bound to the account's sessionVersion, so a password change, a new or removed
// authenticator app, or a password reset makes every browser give a code again.
function trustBrowser(res, account, secret, currentTime) {
  addCookie(res, TRUST_COOKIE, signValue(secret, "trusted-browser", { accountId: account.id, sessionVersion: account.sessionVersion, exp: currentTime + TRUST_AGE_SECONDS }), TRUST_AGE_SECONDS);
}

function trustedBrowser(req, account, secret, currentTime) {
  const value = readSigned(req, TRUST_COOKIE, secret, "trusted-browser", currentTime);
  return Boolean(value && value.accountId === account.id && value.sessionVersion === account.sessionVersion);
}

const passwordMark = (secret, account) => digest(secret, `password-mark:${account.passwordHash}`).slice(0, 32);

function panelOrigin(value) {
  if (typeof value !== "string" || value.length > 500) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.origin : null;
  } catch { return null; }
}

// Cloud events (connections, AI permissions) and each server's own activity
// log (files, domains, SSL, commands...), filtered by owner before resolving
// server names or applying pagination.
const ACTIVITY_FILTERS = ["category", "server", "site", "result", "via", "q"];
async function activityModel(state, accountId, connections, filters, activity) {
  const byId = new Map(connections.map((row) => [row.id, row]));
  const value = (name) => String(filters?.get(name) ?? "").trim().slice(0, 200);
  const filter = Object.fromEntries(ACTIVITY_FILTERS.map((name) => [name, value(name)]));
  filter.site = filter.site.toLowerCase();
  const query = filter.q.toLowerCase();
  const page = Math.max(1, Math.min(100000, parseInt(filters?.get("page"), 10) || 1));
  const size = filters ? 30 : 5;
  const all = [];
  const add = (item) => { if (!item.connectionId || byId.has(item.connectionId)) all.push({ ...item, server: byId.get(item.connectionId) }); };
  for (const event of state.events) {
    if (event.accountId !== accountId || !event.connectionId) continue;
    add({ at: event.at, category: event.type === "site.restarted" ? "deploy" : "servers", connectionId: event.connectionId, site: typeof event.domain === "string" ? event.domain.toLowerCase() : null, channel: "cloud", result: "success", event });
  }
  for (const event of state.appPolicyEvents) {
    if (event.accountId !== accountId) continue;
    add({ at: event.at, category: /^app\.(policy_|server_)/.test(event.type) ? "permissions" : "apps", connectionId: event.serverId || event.connectionId || null, site: null, channel: "cloud", result: "success", event });
  }
  if (activity) {
    for (const entry of await activity.list(connections.map((row) => row.id))) add({ at: entry.at, category: entry.kind, connectionId: entry.connectionId, site: entry.site, channel: entry.channel, result: entry.result, entry });
  }
  const sites = [...new Set(all.map((item) => item.site).filter(Boolean))].sort();
  const matches = (item) =>
    (!filter.category || item.category === filter.category) &&
    (!filter.server || filter.server === (item.connectionId || "account")) &&
    (!filter.site || item.site === filter.site) &&
    (!filter.result || item.result === filter.result) &&
    (!filter.via || item.channel === filter.via) &&
    (!query || [item.entry?.summary, item.entry?.command, item.entry?.actor, item.entry?.error, item.site, item.event?.type, item.event?.tool, item.server?.nickname, item.server?.serverIp].some((text) => typeof text === "string" && text.toLowerCase().includes(query)));
  const items = all.filter(matches).sort((x, y) => String(y.at).localeCompare(String(x.at)));
  return { items: items.slice((page - 1) * size, page * size), more: items.length > page * size, page, filters: filter, sites, total: items.length };
}

function safeNext(value, origin) {
  const pluginPath = safePluginReturnPath(value, origin);
  if (pluginPath) return pluginPath;
  const ssoPath = safeSsoReturnPath(value, origin);
  if (ssoPath) return ssoPath;
  if (typeof value !== "string" || value.length > 600) return "/dashboard";
  try {
    const parsed = new URL(value, origin);
    const server = panelOrigin(parsed.searchParams.get("server"));
    if (parsed.origin !== origin) return "/dashboard";
    // The confirm and Account pages carry their own checked return address.
    if (["/confirm", "/account"].includes(parsed.pathname) && parsed.searchParams.get("next")) return `${parsed.pathname}?next=${encodeURIComponent(safeNext(parsed.searchParams.get("next"), origin))}`;
    if (["/chatgpt", "/account", "/admin", "/permissions", "/ssh", "/activity", "/setup"].includes(parsed.pathname)) return parsed.pathname;
    if (parsed.pathname === "/owner") return "/admin";
    if (parsed.pathname === "/dashboard" && !server && !parsed.searchParams.has("q")) return "/dashboard";
    if (parsed.pathname.startsWith("/servers/") && UUID.test(parsed.pathname.slice("/servers/".length))) return parsed.pathname;
    if (parsed.pathname === "/connect" && server)
      return `/connect?server=${encodeURIComponent(server)}`;
    if (["/servers", "/dashboard", "/switch-server"].includes(parsed.pathname)) {
      const params = new URLSearchParams();
      if (parsed.pathname === "/servers" && parsed.searchParams.get("add") === "1") params.set("add", "1");
      if (server) params.set("server", server);
      const query = text(parsed.searchParams.get("q"), 120);
      if (query) params.set("q", query);
      return `/servers${params.size ? `?${params}` : ""}`;
    }
    if (/^\/chatgpt\/(?:native-)?approvals\/[A-Za-z0-9_-]{32}$/.test(parsed.pathname)) return parsed.pathname;
    return "/dashboard";
  } catch { return "/dashboard"; }
}

// Where the Account and confirm pages send the visitor next. Reads `next`, or the
// `serverId`/`server` fields that links and forms used before v0.1.366.
function accountNext(values, origin) {
  const read = (key) => (typeof values?.get === "function" ? values.get(key) : values?.[key]) ?? null;
  const next = read("next");
  if (typeof next === "string" && next) return safeNext(next, origin);
  const serverId = read("serverId");
  if (UUID.test(serverId ?? "")) return `/servers/${String(serverId).toLowerCase()}`;
  const server = panelOrigin(read("server"));
  return server ? `/servers?server=${encodeURIComponent(server)}` : null;
}

async function body(req, type, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Request is too large"), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (type === "json") {
    if (!req.headers["content-type"]?.startsWith("application/json")) throw Object.assign(new Error("JSON required"), { status: 415 });
    try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie ?? "").split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf("=");
    if (at <= 0) return [part, ""];
    try { return [part.slice(0, at), decodeURIComponent(part.slice(at + 1))]; }
    catch { return [part.slice(0, at), ""]; }
  }));
}

// options.nonce keeps the CSRF token of a session that only confirmed its identity
// again, so forms already open in other tabs of that browser keep working.
function makeSession(account, secret, currentTime, options = {}) {
  const payload = Buffer.from(JSON.stringify({ accountId: account.id, sessionVersion: account.sessionVersion, authTime: currentTime, ...(options.mfa ? { mfaTime: currentTime } : {}), exp: currentTime + SESSION_AGE_SECONDS, nonce: typeof options.nonce === "string" && /^[0-9a-f]{36}$/.test(options.nonce) ? options.nonce : randomBytes(18).toString("hex") })).toString("base64url");
  return `${payload}.${digest(secret, payload)}`;
}

// A session that passed a second factor at sign-in (code, passkey, or a trusted
// browser). Server and permission actions need only this; changes to how the
// account signs in still need a recent check (hasRecentPrivilegeAuth).
function hasStrongSession(session, account) {
  return hasStrongAuth(account) && Number.isInteger(session?.mfaTime);
}

function hasRecentPrivilegeAuth(session, account, currentTime) {
  return hasStrongAuth(account) && Number.isInteger(session?.authTime) && Number.isInteger(session?.mfaTime) && currentTime - session.authTime <= RECENT_AUTH_SECONDS && currentTime - session.mfaTime <= RECENT_AUTH_SECONDS;
}

function readSession(req, secret, currentTime) {
  const token = cookies(req)[COOKIE_NAME];
  if (!token) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra || !equal(digest(secret, payload), signature)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof value.accountId === "string" && UUID.test(value.accountId) && Number.isInteger(value.sessionVersion) && value.sessionVersion >= 0 && Number.isInteger(value.exp) && value.exp >= currentTime && typeof value.nonce === "string" && /^[0-9a-f]{36}$/.test(value.nonce) ? value : null;
  } catch { return null; }
}

// Asks the connected server itself whether its root or panel user just created this
// one-time code (`panelavo-cloud-password-reset <username>` on the server). The
// server is reached at the address stored on the account's connection, never one
// taken from the link, and it deletes the code once it answers yes.
async function redeemPanelPasswordReset(origin, username, code) {
  const response = await fetch(`${origin}/api/cloud/password-reset`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username, code }),
  });
  if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return false; }
  const value = await response.json().catch(() => null);
  return value?.ok === true;
}

function csrf(session, secret) { return digest(secret, `csrf:${session.nonce}`); }
function tokenHash(secret, token) { return digest(secret, `report:${token}`); }
function inviteHash(secret, code) { return digest(secret, `invite:${code}`); }
function validFormOrigin(req, origin) { return typeof req.headers.origin === "string" && req.headers.origin === origin; }

function publicServerMetadata(explicitIp, requestIp, lookupRegion) {
  const serverIp = explicitIp ?? (isPublicIp(requestIp) ? requestIp : null);
  if (!serverIp) return null;
  let region = null;
  try {
    const resolved = lookupRegion(serverIp);
    region = typeof resolved === "string" ? text(resolved, 160) || null : null;
  } catch {
    region = null;
  }
  return { serverIp, region };
}

function applyServerMetadata(state, installation, metadata) {
  if (!metadata) return;
  const previousIp = isPublicIp(installation.serverIp) ? installation.serverIp : null;
  installation.serverIp = metadata.serverIp;
  installation.region = metadata.region;
  if (previousIp && previousIp !== metadata.serverIp) {
    event(state, "server.address_changed", {
      clientId: installation.clientId,
      installationId: installation.id,
      fromIp: previousIp,
      toIp: metadata.serverIp,
    });
  }
}

function rateLimiter({ limit, windowMs }) {
  const entries = new Map();
  return (key) => {
    const time = Date.now();
    if (entries.size >= 10_000) {
      for (const [candidate, value] of entries) if (value.resetAt <= time) entries.delete(candidate);
      if (entries.size >= 10_000) entries.delete(entries.keys().next().value);
    }
    const entry = entries.get(key);
    if (!entry || entry.resetAt <= time) {
      entries.set(key, { count: 1, resetAt: time + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

function isLoopback(address) {
  if (typeof address !== "string") return false;
  const normalized = address.toLowerCase();
  return normalized === "::1" || normalized === "127.0.0.1" || normalized.startsWith("127.") || normalized === "::ffff:127.0.0.1";
}

function rateLimitAddress(req) {
  const peer = req.socket.remoteAddress;
  const forwarded = req.headers["x-real-ip"];
  if (isLoopback(peer) && typeof forwarded === "string" && isIP(forwarded.trim())) return forwarded.trim();
  return peer ?? "unknown";
}

export async function verifyPassword(password, encoded) {
  const [scheme, saltHex, expectedHex] = String(encoded).split("$");
  if (scheme !== "scrypt" || !/^[0-9a-f]{32}$/i.test(saltHex ?? "") || !/^[0-9a-f]{128}$/i.test(expectedHex ?? "")) return false;
  const actual = await scrypt(String(password), Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1 });
  return equal(actual.toString("hex"), expectedHex.toLowerCase());
}

export async function hashPassword(password, salt = randomBytes(16)) {
  const result = await scrypt(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${result.toString("hex")}`;
}

function clientView(state) {
  return state.clients.map((client) => ({
    ...client,
    installations: state.installations.filter((installation) => installation.clientId === client.id).map(({ tokenHash: _, lastReportAt, ...installation }) => ({
      ...installation,
      lastSeenAt: lastReportAt,
      events: state.events.filter((item) => item.installationId === installation.id).map(({ clientId: _clientId, installationId: _installationId, ...item }) => item),
    })),
  }));
}

function ownerViewModel(state, account, csrfToken, invite = null) {
  // Servers every account removed, and registrations the owner removed, leave the list.
  const connections = state.connections.filter((connection) => !connection.removedAt).map(sanitizeConnection).map((connection) => connection.accountId === account.id ? connection : { ...connection, nickname: null });
  const installations = state.installations.filter((installation) => !installation.removedAt).map(sanitizeInstallation);
  const byInstallationId = new Map(installations.map((installation) => [installation.id, installation]));
  for (const connection of connections) {
    if (!connection.installationId) continue;
    const existing = byInstallationId.get(connection.installationId);
    if (existing) {
      if (!existing.serverIp) existing.serverIp = connection.serverIp;
      if (!existing.region) existing.region = connection.region;
      if (!existing.origin) existing.origin = connection.origin;
      if (!existing.lastSeenAt) existing.lastSeenAt = connection.lastCheckedAt;
      if (connection.accountId === account.id && connection.nickname) existing.nickname = connection.nickname;
      continue;
    }
    const installation = {
      id: connection.installationId,
      clientId: null,
      serverIp: connection.serverIp,
      region: connection.region,
      nickname: connection.accountId === account.id ? connection.nickname : null,
      version: connection.version,
      status: connection.status,
      origin: connection.origin,
      registeredAt: connection.connectedAt,
      lastSeenAt: connection.lastCheckedAt,
      disconnectedAt: null,
    };
    installations.push(installation);
    byInstallationId.set(installation.id, installation);
  }
  return {
    account,
    csrf: csrfToken,
    accounts: state.accounts.map(publicAccount),
    connections,
    installations,
    feedbackReports: (state.feedbackReports ?? []).map(({ reporterKey: _reporterKey, fingerprint: _fingerprint, ...report }) => report).reverse(),
    legacyClients: clientView(state),
    invite,
    summary: { accounts: state.accounts.length, connections: connections.length, installations: installations.length },
  };
}

function event(state, type, details = {}) {
  state.events.push({ id: randomUUID(), type, at: nowIso(), ...details });
}

export async function createRegistryServer(options = {}) {
  const config = {
    origin: options.origin ?? process.env.REGISTRY_ORIGIN ?? "https://panelavo.cloud",
    adminUser: options.adminUser ?? process.env.REGISTRY_ADMIN_USER,
    passwordHash: options.passwordHash ?? process.env.REGISTRY_ADMIN_PASSWORD_HASH,
    sessionSecret: options.sessionSecret ?? process.env.REGISTRY_SESSION_SECRET,
    dataPath: options.dataPath ?? process.env.REGISTRY_DATA_PATH ?? join(HERE, "data", "registry.json"),
  };
  if (!/^https:\/\/[^/]+$/.test(config.origin)) throw new Error("REGISTRY_ORIGIN must be an HTTPS origin without a path");
  const adminUsername = normalizeUsername(config.adminUser);
  if (!isValidUsername(adminUsername)) throw new Error("REGISTRY_ADMIN_USER must be a valid 3-64 character username or email");
  if (!config.passwordHash) throw new Error("REGISTRY_ADMIN_PASSWORD_HASH is required");
  if (!config.sessionSecret || config.sessionSecret.length < 32) throw new Error("REGISTRY_SESSION_SECRET must be at least 32 characters");

  const store = options.store ?? new RegistryStore(config.dataPath);
  await store.load();
  const existingState = store.snapshot();
  const requiresExistingKeyring = existingState.accounts.some((item) => item.mfa || item.mfaPending)
    || [...existingState.connections, ...existingState.pendingConnections].some((item) => item.encryptedCredentials?.startsWith("v2.") || item.cloudSshAuthorizations?.some((authorization) => authorization.encryptedPrivateKey?.startsWith("v2.")))
    || existingState.accountSshAuthorizations.some((item) => item.encryptedPrivateKey?.startsWith("v2."));
  const keyring = options.keyring ?? await loadRegistryKeyring(
    options.keyringPath ?? keyringPathFor(config.dataPath),
    config.sessionSecret,
    { allowCreate: !requiresExistingKeyring },
  );
  await store.mutate((state) => {
    for (const account of state.accounts) {
      if (account.mfaPending) delete account.mfaPending.uri;
    }
    for (const connection of state.connections) {
      if (typeof connection.encryptedCredentials === "string" && /^v[12]\./.test(connection.encryptedCredentials)) {
        const opened = openCredentials(connection.encryptedCredentials, keyring.delegation);
        if (connection.encryptedCredentials.startsWith("v1.")) connection.encryptedCredentials = sealCredentials(opened, keyring.delegation);
      }
      for (const authorization of connection.cloudSshAuthorizations ?? []) {
        if (typeof authorization.encryptedPrivateKey !== "string" || !/^v[12]\./.test(authorization.encryptedPrivateKey)) continue;
        const binding = { accountId: connection.accountId, connection, domain: authorization.domain, authorizationId: authorization.id };
        const opened = openSshPrivateKey(authorization.encryptedPrivateKey, keyring.cloudSsh, binding);
        if (authorization.encryptedPrivateKey.startsWith("v1.")) authorization.encryptedPrivateKey = sealSshPrivateKey(opened, keyring.cloudSsh, binding);
      }
    }
    for (const pending of state.pendingConnections) {
      if (typeof pending.encryptedCredentials === "string" && /^v[12]\./.test(pending.encryptedCredentials)) {
        const opened = openCredentials(pending.encryptedCredentials, keyring.delegation);
        if (pending.encryptedCredentials.startsWith("v1.")) pending.encryptedCredentials = sealCredentials(opened, keyring.delegation);
      }
    }
    for (const authorization of state.accountSshAuthorizations) {
      if (typeof authorization.encryptedPrivateKey === "string" && /^v[12]\./.test(authorization.encryptedPrivateKey)) {
        const opened = openAccountSshKey(authorization.encryptedPrivateKey, keyring.accountSsh, authorization);
        if (authorization.encryptedPrivateKey.startsWith("v1.")) authorization.encryptedPrivateKey = sealAccountSshKey(opened, keyring.accountSsh, authorization);
      }
    }
    for (const grant of state.pluginGrants) {
      if (!Number.isInteger(grant.strongAuthAt)) {
        grant.canAdminister = false;
        grant.canUseAccountSsh = false;
      }
    }
  });
  await store.mutate((state) => {
    const persistedOwners = state.accounts.filter((account) => account.role === "owner");
    if (persistedOwners.length === 1) return;
    if (persistedOwners.length > 1) throw new Error("Registry contains multiple owner accounts");
    const existing = state.accounts.find((account) => account.username === adminUsername);
    if (existing) throw new Error("Configured registry owner username belongs to a member account");
    const at = nowIso();
    state.accounts.push({ id: randomUUID(), username: adminUsername, displayName: text(config.adminUser, 100), passwordHash: config.passwordHash, role: "owner", sessionVersion: 0, createdAt: at });
  });
  const lookupRegion = options.lookupRegion ?? await createRegionLookup(process.env.REGISTRY_GEOIP_PATH ?? join(dirname(config.dataPath), "dbip-city-lite.mmdb"));
  const activity = options.activity ?? createActivityStore(join(dirname(config.dataPath), "server-activity"));
  const cloudManagement = options.cloudManagement ?? createCloudManagement({
    store,
    origin: config.origin,
    secret: keyring.delegation,
    cloudSshSecret: keyring.cloudSsh,
    lookupRegion,
    activity,
  });
  const sso = await createSsoProvider({
    store,
    origin: config.origin,
    keyPath: join(dirname(config.dataPath), "panelavo-sso-signing.json"),
    connectionClientId: (connection) => openCredentials(connection.encryptedCredentials, keyring.delegation).clientId,
  });
  const views = options.views ?? registryViews;
  // Server, permission and admin actions need a session that passed the second
  // step at sign-in, not a fresh code each time.
  const privilegeAuthOkay = (session, account) => options.requireRecentAuth === false || hasStrongSession(session, account);
  const redeemPasswordReset = options.redeemPasswordReset ?? redeemPanelPasswordReset;
  // Checks an authenticator or recovery code for a sign-in whose password was just
  // checked; a recovery code is used up. Returns the account, or null.
  const finishSecondStep = async (record, code, passwordHash) => {
    const verification = verifyMfaCode(record, code, keyring.mfa);
    if (!verification) return null;
    return store.mutate((state) => {
      const current = state.accounts.find((candidate) => candidate.id === record.id && candidate.sessionVersion === record.sessionVersion && candidate.passwordHash === passwordHash);
      if (!current) return null;
      if (verification.type === "recovery") {
        const before = current.mfa.recoveryCodeHashes.length;
        current.mfa.recoveryCodeHashes = current.mfa.recoveryCodeHashes.filter((hash) => hash !== verification.hash);
        if (current.mfa.recoveryCodeHashes.length === before) return null;
      }
      return current;
    });
  };
  // Every sensitive action sends the visitor to one confirm page that returns them to `next`;
  // an account without a passkey or authenticator app adds one on the Account page first.
  const confirmFirst = (res, record, next) => {
    const back = encodeURIComponent(safeNext(next, config.origin));
    return redirect(res, hasStrongAuth(record) ? `/confirm?next=${back}` : `/account?next=${back}`);
  };
  const renderConfirm = (model) => (views.renderConfirm ?? registryViews.renderConfirm)(model);
  const pendingMfaSetup = async (record) => {
    if (!record.mfaPending?.encryptedSecret || record.mfaPending.expiresAt <= Date.now()) return null;
    const secret = openMfaSecret(record.mfaPending.encryptedSecret, keyring.mfa, record.id);
    const uri = mfaSetupUri(secret, record.username);
    return { secret, uri, qr: await QRCode.toString(uri, { type: "svg", margin: 2, errorCorrectionLevel: "M" }) };
  };
  const pluginOAuth = createAccountPluginOAuth({
    store,
    origin: config.origin,
    secret: config.sessionSecret,
    requireStrongAuth: ({ account, session }) => privilegeAuthOkay(session, account, Math.floor(Date.now() / 1000)),
  });
  const accessPolicy = options.accessPolicy ?? createAccessPolicy({ store, origin: config.origin, secret: config.sessionSecret });
  const accountSsh = options.accountSsh ?? createAccountSshController({ store, secret: keyring.accountSsh, management: cloudManagement });
  cloudManagement.setAccountSshController?.(accountSsh);
  const nativeApprovals = options.nativeApprovals ?? createNativeBrowserApprovals({ store, accessPolicy, origin: config.origin, secret: config.sessionSecret });
  const pluginMcp = createAccountPluginMcp({ store, management: cloudManagement, oauth: pluginOAuth, origin: config.origin, accessPolicy, accountSsh, nativeApprovals });
  const permitLogin = rateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 });
  const permitSecondStep = rateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 });
  const permitSignup = rateLimiter({ limit: 3, windowMs: 60 * 60 * 1000 });
  const permitApi = rateLimiter({ limit: 120, windowMs: 60 * 1000 });
  const permitPlugin = rateLimiter({ limit: 240, windowMs: 60 * 1000 });
  const permitSensitive = rateLimiter({ limit: 8, windowMs: 15 * 60 * 1000 });
  const passkeys = createPasskeyRoutes({
    store,
    origin: config.origin,
    json,
    body,
    verifyPassword,
    createRecoveryCodes: () => createRecoveryCodes(keyring.mfa),
    startSession: (res, account, nonce) => {
      const currentTime = Math.floor(Date.now() / 1000);
      setSessionCookie(res, makeSession(account, config.sessionSecret, currentTime, { mfa: true, nonce }));
      // A passkey sign-in (not a confirmation) also marks this browser as trusted.
      if (!nonce) { trustBrowser(res, account, config.sessionSecret, currentTime); addCookie(res, SIGNIN_COOKIE, "", 0); }
    },
    safeNext: (value) => safeNext(value, config.origin),
    permit: rateLimiter({ limit: 40, windowMs: 15 * 60 * 1000 }),
  });

  const server = createServer(async (req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    try {
      const url = new URL(req.url, config.origin);
      if (url.origin !== config.origin) return json(res, 400, { error: "invalid_request" });
      const currentTime = Math.floor(Date.now() / 1000);
      const session = readSession(req, config.sessionSecret, currentTime);
      const accountRecord = session ? store.snapshot().accounts.find((candidate) => candidate.id === session.accountId && candidate.sessionVersion === session.sessionVersion) ?? null : null;
      const account = accountRecord ? publicAccount(accountRecord) : null;
      const sessionCsrf = account ? csrf(session, config.sessionSecret) : null;
      const ip = rateLimitAddress(req);

      if (url.pathname === "/mcp" || url.pathname.startsWith("/plugin/oauth/")) {
        if (!permitPlugin(ip)) return json(res, 429, { error: "rate_limited" });
      }
      if (await pluginOAuth.handle(req, res, url, { account, session, csrf: sessionCsrf })) return;
      if (await pluginMcp.handle(req, res, url)) return;

      if (await passkeys.handle(req, res, url, { record: accountRecord, session, csrf: sessionCsrf, ip, recent: hasRecentPrivilegeAuth(session, accountRecord, currentTime) })) return;

      if (url.pathname === "/sso/token" || url.pathname === "/sso/authorize" || url.pathname === "/api/account/servers" || /^\/api\/account\/servers\/[0-9a-f-]{36}\/label$/i.test(url.pathname)) {
        if (!permitApi(ip)) return json(res, 429, { error: "rate_limited" });
      }
      if (await sso.handle(req, res, url, { account, session, csrf: sessionCsrf })) return;

      if (["GET", "HEAD"].includes(req.method) && PUBLIC_ASSETS.has(url.pathname)) {
        const { readFile } = await import("node:fs/promises");
        const assetInfo = PUBLIC_ASSETS.get(url.pathname);
        const asset = await readFile(join(HERE, "public", assetInfo.file));
        res.writeHead(200, {
          "Content-Type": assetInfo.type,
          "Content-Length": asset.byteLength,
          "Cache-Control": `public, max-age=${assetInfo.cache}`,
        });
        return res.end(req.method === "HEAD" ? undefined : asset);
      }
      if (req.method === "GET" && url.pathname === "/") return html(res, views.renderHome());
      if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true });
      if (req.method === "GET" && url.pathname === "/privacy") return html(res, views.renderPrivacy());
      if (req.method === "GET" && url.pathname === "/support") return html(res, (views.renderSupport ?? registryViews.renderSupport)());
      if (req.method === "GET" && url.pathname === "/terms") return html(res, (views.renderTerms ?? registryViews.renderTerms)());
      if (req.method === "GET" && url.pathname === "/chatgpt") {
        const state = store.snapshot();
        const grants = account ? state.pluginGrants.filter((grant) => grant.accountId === account.id && !grant.revokedAt && grant.expiresAt > Date.now()).map((grant) => ({ id: grant.id, clientName: grant.clientName, createdAt: grant.createdAt, expiresAt: grant.expiresAt, capabilityRevision: grant.capabilityRevision ?? 1, canAdminister: grant.canAdminister === true, canUseAccountSsh: grant.canUseAccountSsh === true })) : [];
        return html(res, (views.renderChatgpt ?? registryViews.renderChatgpt)({ account, csrf: sessionCsrf, grants, disconnected: url.searchParams.get("disconnected") === "1" }));
      }
      if (req.method === "GET" && ["/setup", "/activity", "/permissions", "/ssh", "/dashboard"].includes(url.pathname)
          && !(url.pathname === "/dashboard" && (url.searchParams.has("server") || url.searchParams.has("q")))) {
        if (!account) return redirect(res, "/login?next=" + encodeURIComponent(url.pathname));
        const state = store.snapshot();
        const owned = state.connections.filter((item) => item.accountId === account.id).map(sanitizeConnection);
        const base = { account, csrf: sessionCsrf };
        if (url.pathname === "/dashboard") {
          // Deleted servers leave the lists but keep their names in the activity history.
          return html(res, registryViews.renderOverview({ ...base, connections: owned.filter((row) => !row.removedAt), ...await activityModel(state, account.id, owned, null, activity) }));
        }
        if (url.pathname === "/activity") {
          return html(res, registryViews.renderActivity({ ...base, connections: owned, ...await activityModel(state, account.id, owned, url.searchParams, activity) }));
        }
        const connections = owned.filter((row) => row.status === "active");
        if (url.pathname === "/setup") {
          const linked = state.pluginGrants.some((item) => item.accountId === account.id && !item.revokedAt && item.expiresAt > Date.now());
          return html(res, registryViews.renderSetup({ ...base, secured: hasStrongAuth(accountRecord), linked, connected: connections.length > 0, step: Number(url.searchParams.get("step")) }));
        }
        if (url.pathname === "/permissions") {
          return html(res, registryViews.renderPermissions({ ...base, connections,
            aiServers: owned.filter((row) => row.status !== "disconnected"),
            policies: state.appPolicies.filter((item) => item.accountId === account.id),
            saved: url.searchParams.get("saved") === "1", policyError: text(url.searchParams.get("policy_error"), 240) }));
        }
        const sshAccount = { ...account, sessionVersion: accountRecord.sessionVersion };
        const ssh = accountSsh?.model ? await Promise.all(connections.map(async (connection) => ({ connectionId: connection.id, connection, active: true, ...(await accountSsh.model({ account: sshAccount, connectionId: connection.id })) }))) : [];
        const knownSsh = new Set(ssh.map((item) => item.connectionId));
        for (const connection of state.connections.filter((item) => item.accountId === account?.id && !item.removedAt && !knownSsh.has(item.id))) {
          const authorizations = (state.accountSshAuthorizations ?? []).filter((item) => item.accountId === account.id && item.connectionId === connection.id && item.status === "revocation_pending").map((item) => Object.fromEntries(["id", "connectionId", "unixUser", "uid", "isRoot", "status", "publicKeyFingerprint", "hostKeyFingerprint", "createdAt", "updatedAt"].map((name) => [name, item[name] ?? null])));
          if (authorizations.length) ssh.push({ connectionId: connection.id, connection: sanitizeConnection(connection), active: false, authorizations });
        }
        return html(res, registryViews.renderSshAccess({ ...base, accountSsh: ssh, sshMessage: url.searchParams.get("ssh") }));
      }
      if (req.method === "GET" && url.pathname === "/signup") {
        const next = safeNext(url.searchParams.get("next"), config.origin);
        return account ? redirect(res, next) : html(res, views.renderSignup({ next }));
      }
      if (req.method === "POST" && url.pathname === "/signup") {
        if (!validFormOrigin(req, config.origin)) return json(res, 403, { error: "invalid_origin" });
        const form = await body(req, "form");
        const next = safeNext(form.next, config.origin);
        if (!permitSignup(ip)) return html(res, views.renderSignup({ error: "Too many sign-up attempts. Try later.", next }), 429);
        const username = normalizeUsername(form.username);
        const displayName = text(form.displayName, 100);
        if (!isValidUsername(username) || !displayName || !isValidPassword(form.password)) {
          return html(res, views.renderSignup({ error: "Use a valid username, display name, and a password between 12 and 128 characters.", next }), 400);
        }
        const passwordHash = await hashPassword(form.password);
        const created = await store.mutate((state) => {
          if (state.accounts.some((candidate) => candidate.username === username)) return null;
          const newAccount = { id: randomUUID(), username, displayName, passwordHash, role: "member", sessionVersion: 0, createdAt: nowIso() };
          state.accounts.push(newAccount);
          return newAccount;
        });
        if (!created) return html(res, views.renderSignup({ error: "That username is already in use.", next }), 409);
        setSessionCookie(res, makeSession(created, config.sessionSecret, currentTime));
        return redirect(res, next === "/dashboard" ? "/setup" : next);
      }
      if (req.method === "GET" && url.pathname === "/login") return account ? redirect(res, safeNext(url.searchParams.get("next"), config.origin)) : html(res, views.renderLogin({ next: safeNext(url.searchParams.get("next"), config.origin), success: url.searchParams.get("reset") === "1" ? "Password changed. Sign in with your new password." : null, error: url.searchParams.get("expired") === "1" ? "That sign-in took too long. Enter your password again." : null }));
      if (req.method === "POST" && url.pathname === "/login") {
        if (!validFormOrigin(req, config.origin)) return html(res, views.renderLogin({ error: "This sign-in request could not be verified. Please try again from this refreshed page.", next: "/dashboard" }), 403);
        const form = await body(req, "form");
        const next = safeNext(form.next, config.origin);
        if (!permitLogin(ip)) return html(res, views.renderLogin({ error: "Too many attempts. Try later.", next }), 429);
        const username = normalizeUsername(form.username);
        const loginAccount = store.snapshot().accounts.find((candidate) => candidate.username === username);
        const validPassword = await verifyPassword(form.password, loginAccount?.passwordHash ?? config.passwordHash);
        if (!loginAccount || !validPassword) {
          return html(res, views.renderLogin({ error: "Invalid sign-in details.", next }), 401);
        }
        if (!hasStrongAuth(loginAccount)) {
          setSessionCookie(res, makeSession(loginAccount, config.sessionSecret, currentTime));
          return redirect(res, next);
        }
        // A browser that passed the second step before goes straight in.
        if (trustedBrowser(req, loginAccount, config.sessionSecret, currentTime)) {
          setSessionCookie(res, makeSession(loginAccount, config.sessionSecret, currentTime, { mfa: true }));
          trustBrowser(res, loginAccount, config.sessionSecret, currentTime);
          return redirect(res, next);
        }
        // Clients that still send a code with the password keep working.
        if (typeof form.mfaCode === "string" && form.mfaCode.trim()) {
          const authenticated = await finishSecondStep(loginAccount, form.mfaCode, loginAccount.passwordHash);
          if (!authenticated) return html(res, views.renderLogin({ error: "Invalid sign-in details or authentication code.", next }), 401);
          setSessionCookie(res, makeSession(authenticated, config.sessionSecret, currentTime, { mfa: true }));
          return redirect(res, next);
        }
        // Otherwise the code or passkey is asked on its own page.
        addCookie(res, SIGNIN_COOKIE, signValue(config.sessionSecret, "signin-step", { accountId: loginAccount.id, sessionVersion: loginAccount.sessionVersion, password: passwordMark(config.sessionSecret, loginAccount), exp: currentTime + SIGNIN_AGE_SECONDS }), SIGNIN_AGE_SECONDS);
        return redirect(res, `/login/verify?next=${encodeURIComponent(next)}`);
      }
      if (url.pathname === "/login/verify" && ["GET", "POST"].includes(req.method)) {
        const pending = readSigned(req, SIGNIN_COOKIE, config.sessionSecret, "signin-step", currentTime);
        const pendingAccount = pending ? store.snapshot().accounts.find((candidate) => candidate.id === pending.accountId && candidate.sessionVersion === pending.sessionVersion && equal(passwordMark(config.sessionSecret, candidate), pending.password)) : null;
        const form = req.method === "POST" ? await body(req, "form") : null;
        const next = safeNext(form ? form.next : url.searchParams.get("next"), config.origin);
        if (!pendingAccount || !hasStrongAuth(pendingAccount)) return redirect(res, `/login?next=${encodeURIComponent(next)}&expired=1`);
        const model = { next, codes: Boolean(pendingAccount.mfa?.encryptedSecret), passkeys: Boolean(pendingAccount.passkeys?.length) };
        const renderVerify = (values, status = 200) => html(res, (views.renderLoginVerify ?? registryViews.renderLoginVerify)({ ...model, ...values }), status);
        if (req.method === "GET") return renderVerify({});
        if (!validFormOrigin(req, config.origin)) return renderVerify({ error: "This sign-in request could not be verified. Try again." }, 403);
        if (!permitSecondStep(`${pendingAccount.id}:${ip}`)) return renderVerify({ error: "Too many attempts. Try later." }, 429);
        const authenticated = await finishSecondStep(pendingAccount, form.mfaCode, pendingAccount.passwordHash);
        if (!authenticated) return renderVerify({ error: "That code is not correct, or it was already used." }, 401);
        setSessionCookie(res, makeSession(authenticated, config.sessionSecret, currentTime, { mfa: true }));
        if (form.remember === "1") trustBrowser(res, authenticated, config.sessionSecret, currentTime);
        addCookie(res, SIGNIN_COOKIE, "", 0);
        return redirect(res, next);
      }
      if (req.method === "GET" && url.pathname === "/forgot-password") return html(res, (views.renderForgotPassword ?? registryViews.renderForgotPassword)({}));
      if (url.pathname === "/reset-password" && ["GET", "POST"].includes(req.method)) {
        const form = req.method === "POST" ? await body(req, "form") : Object.fromEntries(url.searchParams);
        const link = { server: panelOrigin(form.server), username: normalizeUsername(form.user), code: String(form.code ?? "").toLowerCase() };
        const renderReset = (values, status = 200) => html(res, (views.renderResetPassword ?? registryViews.renderResetPassword)({ ...link, ...values }), status);
        if (!link.server || !isValidUsername(link.username) || !RESET_CODE.test(link.code)) return renderReset({ invalid: true }, 400);
        // Opening the link only shows the form; the one-time code is used on submit.
        if (req.method === "GET") return renderReset({});
        if (!validFormOrigin(req, config.origin)) return renderReset({ error: "This request could not be verified. Open the link again." }, 403);
        if (!permitSensitive(`reset:${ip}`)) return renderReset({ error: "Too many attempts. Try again later." }, 429);
        if (!isValidPassword(form.password) || form.password !== form.passwordAgain) return renderReset({ error: "Enter the same new password twice, 12 to 128 characters." }, 400);
        const state = store.snapshot();
        const target = state.accounts.find((candidate) => candidate.username === link.username);
        // Only a server connected to this account can vouch for it.
        const connection = target && state.connections.find((item) => item.accountId === target.id && item.origin === link.server && !item.removedAt && item.status !== "disconnected");
        const redeemed = connection ? await redeemPasswordReset(connection.origin, link.username, link.code).catch(() => false) : false;
        if (!redeemed) return renderReset({ error: "This link is not valid, expired or was already used. Run the command on the server again for a new one." }, 400);
        const nextPasswordHash = await hashPassword(form.password);
        const changed = await store.mutate((current) => {
          const row = current.accounts.find((candidate) => candidate.id === target.id);
          if (!row) return null;
          row.passwordHash = nextPasswordHash;
          // Signs out every session and makes every browser give a code once more.
          row.sessionVersion += 1;
          event(current, "account.password_reset", { accountId: row.id, connectionId: connection.id });
          return row;
        });
        if (!changed) return renderReset({ error: "The account changed. Run the command again." }, 409);
        return redirect(res, "/login?reset=1");
      }

      if (url.pathname.startsWith("/api/v1/")) {
        if (!permitApi(ip)) return json(res, 429, { error: "rate_limited" });
        return await handlePublicApi({ req, res, url, store, secret: config.sessionSecret, lookupRegion, requestIp: ip });
      }

      if (req.method === "GET" && url.pathname === "/connect") {
        const server = panelOrigin(url.searchParams.get("server"));
        const next = server ? `/connect?server=${encodeURIComponent(server)}` : "/servers";
        if (!account) return redirect(res, `/login?next=${encodeURIComponent(next)}`);
        return redirect(res, server ? `/servers?server=${encodeURIComponent(server)}` : "/servers");
      }

      if (url.pathname === "/servers" || url.pathname === "/dashboard" || url.pathname === "/switch-server" || url.pathname === "/owner" || url.pathname === "/admin" || url.pathname === "/account" || url.pathname === "/account/profile" || url.pathname === "/account/mfa" || url.pathname === "/account/passkeys/remove" || url.pathname === "/account/reauthenticate" || url.pathname === "/confirm" || url.pathname.startsWith("/admin/") || url.pathname === "/logout" || url.pathname.startsWith("/servers/") || url.pathname.startsWith("/chatgpt/")) {
        if (!account) {
          if (req.method !== "GET") return json(res, 401, { error: "unauthorized" });
          const next = safeNext(`${url.pathname}${url.search}`, config.origin);
          return redirect(res, `/login?next=${encodeURIComponent(next)}`);
        }
        if (req.method === "GET" && ["/dashboard", "/switch-server"].includes(url.pathname)) {
          const params = new URLSearchParams();
          const server = panelOrigin(url.searchParams.get("server"));
          const query = text(url.searchParams.get("q"), 120);
          if (server) params.set("server", server);
          if (query) params.set("q", query);
          return redirect(res, `/servers${params.size ? `?${params}` : ""}`);
        }
        if (req.method === "GET" && url.pathname === "/owner") return redirect(res, "/admin");
        const serverActionId = url.pathname.match(/^\/servers\/([0-9a-f-]{36})\/(?:reconnect|ssh\/(?:request|run))$/i)?.[1];
        if (req.method === "POST" && (url.pathname === "/servers/connect" || serverActionId) && !privilegeAuthOkay(session, accountRecord, currentTime))
        {
          // Keep the typed address, so the visitor returns to it after confirming.
          const server = url.pathname === "/servers/connect" ? panelOrigin((await body(req, "form")).origin) : null;
          return confirmFirst(res, accountRecord, serverActionId ? `/servers/${serverActionId}` : server ? `/servers?server=${encodeURIComponent(server)}` : "/servers");
        }
        if (url.pathname.startsWith("/servers/") && await cloudManagement.handle(req, res, url, account, sessionCsrf, { ...account, sessionVersion: accountRecord.sessionVersion })) return;
        if (req.method === "GET" && url.pathname === "/servers") {
          const state = store.snapshot();
          const connections = state.connections.filter((connection) => connection.accountId === account.id && !connection.removedAt).map(sanitizeConnection);
          const query = text(url.searchParams.get("q"), 120);
          const matching = query ? connections.filter((connection) => [connection.serverIp, connection.region, connection.nickname, connection.origin, connection.remoteUser?.username].some((value) => typeof value === "string" && value.toLowerCase().includes(query.toLowerCase()))) : connections;
          return html(res, views.renderDashboard({
            account,
            csrf: sessionCsrf,
            connections: matching,
            add: url.searchParams.get("add") === "1",
            query,
            pendingOrigin: panelOrigin(url.searchParams.get("server")),
            summary: { servers: connections.length, active: connections.filter((connection) => connection.status === "active").length },
          }));
        }
        if (req.method === "GET" && url.pathname === "/admin") {
          if (account.role !== "owner") return json(res, 403, { error: "forbidden" });
          const state = store.snapshot();
          return html(res, views.renderOwner(ownerViewModel(state, account, sessionCsrf)));
        }
        if (req.method === "GET" && url.pathname === "/account") {
          const next = accountNext(url.searchParams, config.origin);
          // Links from before v0.1.366 still ask for a confirmation here.
          if (url.searchParams.get("reauth") === "required" && hasStrongAuth(accountRecord)) return confirmFirst(res, accountRecord, next ?? "/account");
          const mfaSetup = await pendingMfaSetup(accountRecord);
          return html(res, views.renderAccount({ account, csrf: sessionCsrf, mfaSetup, next, recent: hasRecentPrivilegeAuth(session, accountRecord, currentTime), success: url.searchParams.get("changed") === "1" ? "Password changed. Other sessions have been signed out." : url.searchParams.get("profile") === "1" ? "Account details updated." : url.searchParams.get("reauth") === "done" ? "Identity confirmed for sensitive actions." : url.searchParams.get("passkey") === "added" ? "Passkey added. You can sign in with it now." : url.searchParams.get("passkey") === "removed" ? "Passkey removed. It can no longer sign in." : url.searchParams.get("mfa") === "disabled" ? "Authenticator app turned off. Other sessions were signed out." : null }));
        }
        if (req.method === "GET" && url.pathname === "/confirm") {
          const next = safeNext(url.searchParams.get("next"), config.origin);
          if (!hasStrongAuth(accountRecord)) return confirmFirst(res, accountRecord, next);
          if (hasRecentPrivilegeAuth(session, accountRecord, currentTime)) return redirect(res, next);
          return html(res, renderConfirm({ account, csrf: sessionCsrf, next }));
        }
        const approvalMatch = url.pathname.match(/^\/chatgpt\/approvals\/([A-Za-z0-9_-]{32})$/);
        const nativeApprovalMatch = url.pathname.match(/^\/chatgpt\/native-approvals\/([A-Za-z0-9_-]{32})$/);
        if (req.method === "GET" && nativeApprovalMatch) {
          const approval = await nativeApprovals.get({ accountId: account.id, opaque: nativeApprovalMatch[1] });
          return html(res, registryViews.renderNativeApproval({ account, csrf: sessionCsrf, opaque: nativeApprovalMatch[1], approval }));
        }
        if (req.method === "GET" && approvalMatch) {
          const state = store.snapshot();
          const approval = accessPolicy.getBrowserApproval({ accountId: account.id, opaque: approvalMatch[1] });
          return html(res, (views.renderAppApproval ?? registryViews.renderAppApproval)({ account, csrf: sessionCsrf, opaque: approvalMatch[1], approval: approval ? { tool: approval.tool, action: approval.action, clientName: approval.clientName, reviewFields: approval.reviewFields, server: sanitizeConnection(state.connections.find((item) => item.id === approval.serverId) ?? {}) } : null }));
        }
        if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed" });
        if (!validFormOrigin(req, config.origin)) return json(res, 403, { error: "invalid_origin" });
        const form = await body(req, "form");
        if (!equal(form.csrf, sessionCsrf)) return json(res, 403, { error: "csrf" });
        if (url.pathname === "/logout") {
          setSessionCookie(res, "", 0);
          return redirect(res, "/login");
        }
        if (url.pathname === "/account/profile") {
          const username = normalizeUsername(form.username);
          const displayName = text(form.displayName, 100);
          if (!isValidUsername(username) || !displayName) return html(res, views.renderAccount({ account, csrf: sessionCsrf, error: "Use a valid username and display name." }), 400);
          const changed = await store.mutate((state) => {
            const current = state.accounts.find((candidate) => candidate.id === account.id);
            if (!current || current.sessionVersion !== session.sessionVersion) return null;
            if (state.accounts.some((candidate) => candidate.id !== current.id && normalizeUsername(candidate.username) === username)) return false;
            current.username = username;
            current.displayName = displayName;
            return current;
          });
          if (changed === false) return html(res, views.renderAccount({ account, csrf: sessionCsrf, error: "That username is already in use." }), 409);
          if (!changed) return json(res, 409, { error: "account_changed" });
          return redirect(res, "/account?profile=1");
        }
        if (url.pathname === "/account") {
          if (typeof form.currentPassword !== "string" || !isValidPassword(form.newPassword)) return html(res, views.renderAccount({ account, csrf: sessionCsrf, error: "The new password must be between 12 and 128 characters." }), 400);
          const before = store.snapshot().accounts.find((candidate) => candidate.id === account.id);
          if (!before || !(await verifyPassword(form.currentPassword, before.passwordHash))) return html(res, views.renderAccount({ account, csrf: sessionCsrf, error: "The current password is incorrect." }), 401);
          const nextPasswordHash = await hashPassword(form.newPassword);
          const changed = await store.mutate((state) => {
            const current = state.accounts.find((candidate) => candidate.id === account.id);
            if (!current || current.sessionVersion !== session.sessionVersion || current.passwordHash !== before.passwordHash) return null;
            current.passwordHash = nextPasswordHash;
            current.sessionVersion += 1;
            return current;
          });
          if (!changed) return json(res, 409, { error: "account_changed" });
          setSessionCookie(res, makeSession(changed, config.sessionSecret, currentTime));
          return redirect(res, "/account?changed=1");
        }
        if (url.pathname === "/confirm" || url.pathname === "/account/reauthenticate") {
          // /account/reauthenticate is the address forms used before v0.1.366.
          const next = accountNext(form, config.origin) ?? "/account";
          const model = { account, csrf: sessionCsrf, next };
          if (!permitSensitive(`${account.id}:${ip}`)) return html(res, renderConfirm({ ...model, error: "Too many verification attempts. Try again later." }), 429);
          if (!hasStrongAuth(accountRecord)) return confirmFirst(res, accountRecord, next);
          if (!(await verifyPassword(form.currentPassword, accountRecord.passwordHash))) return html(res, renderConfirm({ ...model, error: "The password or code is not correct." }), 401);
          const verification = verifyMfaCode(accountRecord, form.mfaCode, keyring.mfa);
          if (!verification) return html(res, renderConfirm({ ...model, error: "The password or code is not correct." }), 401);
          const confirmed = await store.mutate((state) => {
            const current = state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion && candidate.passwordHash === accountRecord.passwordHash);
            if (!current) return null;
            if (verification.type === "recovery") {
              const before = current.mfa.recoveryCodeHashes.length;
              current.mfa.recoveryCodeHashes = current.mfa.recoveryCodeHashes.filter((hash) => hash !== verification.hash);
              if (before === current.mfa.recoveryCodeHashes.length) return null;
            }
            return current;
          });
          if (!confirmed) return json(res, 409, { error: "account_changed" });
          setSessionCookie(res, makeSession(confirmed, config.sessionSecret, currentTime, { mfa: true, nonce: session.nonce }));
          return redirect(res, next === "/account" ? "/account?reauth=done" : next);
        }
        if (url.pathname === "/account/passkeys/remove") {
          if (!hasRecentPrivilegeAuth(session, accountRecord, currentTime)) return confirmFirst(res, accountRecord, "/account");
          const removed = await store.mutate((state) => {
            const current = state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion);
            if (!current?.passkeys?.some((item) => item.id === form.passkeyId)) return null;
            current.passkeys = current.passkeys.filter((item) => item.id !== form.passkeyId);
            // Recovery codes only matter while a strong sign-in remains.
            if (!hasStrongAuth(current)) delete current.mfa;
            return current;
          });
          return redirect(res, removed ? "/account?passkey=removed" : "/account");
        }
        if (url.pathname === "/account/mfa") {
          const next = accountNext(form, config.origin);
          // A mistyped code keeps the setup and the visitor's next step on the page.
          const model = { account, csrf: sessionCsrf, mfaSetup: await pendingMfaSetup(accountRecord), next };
          if (!permitSensitive(`${account.id}:${ip}`)) return html(res, views.renderAccount({ ...model, error: "Too many verification attempts. Try again later." }), 429);
          const operation = String(form.operation ?? "");
          if (!(await verifyPassword(form.currentPassword, accountRecord.passwordHash))) return html(res, views.renderAccount({ ...model, error: "The current password is incorrect." }), 401);
          const recentlyConfirmed = hasRecentPrivilegeAuth(session, accountRecord, currentTime);
          // With a passkey on the account, a password alone must not add another strong sign-in.
          if (["start", "confirm"].includes(operation) && accountRecord.passkeys?.length && !recentlyConfirmed) return html(res, views.renderAccount({ ...model, mfaSetup: null, error: "Confirm it’s you first, then set up the authenticator app." }), 403);
          if (operation === "start") {
            if (accountRecord.mfa?.encryptedSecret) return json(res, 409, { error: "mfa_already_enabled" });
            const setup = createMfaSetup(keyring.mfa, account.id, account.username, config.origin);
            await store.mutate((state) => {
              const current = state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion && !candidate.mfa?.encryptedSecret);
              if (!current) return null;
              current.mfaPending = { encryptedSecret: setup.encryptedSecret, expiresAt: Date.now() + 10 * 60_000 };
              return current;
            });
            return redirect(res, `/account?mfa=setup${next ? `&next=${encodeURIComponent(next)}` : ""}`);
          }
          if (operation === "confirm") {
            if (!accountRecord.mfaPending?.encryptedSecret || accountRecord.mfaPending.expiresAt <= Date.now()) return html(res, views.renderAccount({ ...model, error: "This setup expired. Start it again to get a new key." }), 409);
            const pending = { ...accountRecord, mfa: { encryptedSecret: accountRecord.mfaPending.encryptedSecret, recoveryCodeHashes: [] } };
            if (verifyMfaCode(pending, form.mfaCode, keyring.mfa)?.type !== "totp") return html(res, views.renderAccount({ ...model, error: "The code is not valid. Enter the newest code from your authenticator app." }), 401);
            const recovery = createRecoveryCodes(keyring.mfa);
            const enabled = await store.mutate((state) => {
              const current = state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion && candidate.mfaPending?.encryptedSecret === accountRecord.mfaPending.encryptedSecret);
              if (!current) return null;
              current.mfa = { encryptedSecret: current.mfaPending.encryptedSecret, recoveryCodeHashes: recovery.hashes, enrolledAt: nowIso() };
              delete current.mfaPending;
              current.sessionVersion += 1;
              return current;
            });
            if (!enabled) return json(res, 409, { error: "account_changed" });
            const nextSessionToken = makeSession(enabled, config.sessionSecret, currentTime, { mfa: true });
            setSessionCookie(res, nextSessionToken);
            const nextSession = readSession({ headers: { cookie: `${COOKIE_NAME}=${nextSessionToken}` } }, config.sessionSecret, currentTime);
            return html(res, views.renderAccount({ account: publicAccount(enabled), csrf: csrf(nextSession, config.sessionSecret), recoveryCodes: recovery.codes, recent: true, next, success: "Authenticator app turned on. Save these recovery codes now; they will not be shown again." }));
          }
          if (operation === "disable") {
            if (!accountRecord.mfa?.encryptedSecret) return redirect(res, "/account");
            const verification = verifyMfaCode(accountRecord, form.mfaCode, keyring.mfa);
            if (!verification) return html(res, views.renderAccount({ account, csrf: sessionCsrf, error: "The authentication code is not valid." }), 401);
            const disabled = await store.mutate((state) => {
              const current = state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion);
              if (!current) return null;
              if (verification.type === "recovery" && !current.mfa.recoveryCodeHashes.includes(verification.hash)) return null;
              // Passkeys keep their recovery codes.
              if (current.passkeys?.length) current.mfa = { recoveryCodeHashes: current.mfa.recoveryCodeHashes.filter((hash) => hash !== verification.hash) };
              else delete current.mfa;
              delete current.mfaPending; current.sessionVersion += 1; return current;
            });
            if (!disabled) return json(res, 409, { error: "account_changed" });
            setSessionCookie(res, makeSession(disabled, config.sessionSecret, currentTime));
            return redirect(res, "/account?mfa=disabled");
          }
          if (operation === "regenerate") {
            if (!accountRecord.mfa) return redirect(res, "/account");
            const verification = recentlyConfirmed ? { type: "recent" } : verifyMfaCode(accountRecord, form.mfaCode, keyring.mfa);
            if (!verification) return html(res, views.renderAccount({ account, csrf: sessionCsrf, error: "The authentication code is not valid." }), 401);
            const recovery = createRecoveryCodes(keyring.mfa);
            const regenerated = await store.mutate((state) => {
              const current = state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion && candidate.mfa?.encryptedSecret === accountRecord.mfa.encryptedSecret);
              if (!current) return null;
              if (verification.type === "recovery" && !current.mfa.recoveryCodeHashes.includes(verification.hash)) return null;
              current.mfa.recoveryCodeHashes = recovery.hashes;
              return current;
            });
            if (!regenerated) return json(res, 409, { error: "account_changed" });
            const nextSessionToken = makeSession(regenerated, config.sessionSecret, currentTime, { mfa: true });
            setSessionCookie(res, nextSessionToken);
            const nextSession = readSession({ headers: { cookie: `${COOKIE_NAME}=${nextSessionToken}` } }, config.sessionSecret, currentTime);
            return html(res, views.renderAccount({ account: publicAccount(regenerated), csrf: csrf(nextSession, config.sessionSecret), recoveryCodes: recovery.codes, recent: true, success: "Recovery codes replaced. All previous recovery codes are now invalid." }));
          }
          return json(res, 400, { error: "invalid_operation" });
        }
        if (url.pathname === "/chatgpt/server-access") {
          // Which connected servers AI apps may use. All are on by default;
          // turning one back on widens access, so it needs a recent strong sign-in.
          const connectionId = String(form.connectionId ?? "").toLowerCase();
          const enable = form.aiAccess === "on";
          if (!enable && form.aiAccess !== "off") return json(res, 400, { error: "invalid_operation" });
          if (enable && !privilegeAuthOkay(session, accountRecord, currentTime)) return confirmFirst(res, accountRecord, "/permissions");
          const changed = await store.mutate((state) => {
            const connection = state.connections.find((item) => item.id === connectionId && item.accountId === account.id && item.status !== "disconnected");
            if (!connection) return null;
            if ((connection.aiAccess !== false) === enable) return connection;
            if (enable) delete connection.aiAccess;
            else connection.aiAccess = false;
            state.appPolicyEvents.push({ id: randomUUID(), type: enable ? "app.server_enabled" : "app.server_disabled", at: nowIso(), accountId: account.id, serverId: connection.id });
            return connection;
          });
          if (!changed) return json(res, 404, { error: "server_not_found" });
          return redirect(res, "/permissions?saved=1");
        }
        if (url.pathname === "/chatgpt/access-policy") {
          const serverId = form.serverId === "account" || !form.serverId ? null : String(form.serverId).toLowerCase();
          const tool = String(form.tool ?? "");
          const action = form.action ? String(form.action) : null;
          const wantsJson = /(?:^|,)\s*application\/json(?:\s*;[^,]*)?(?:,|$)/i.test(String(req.headers.accept ?? ""));
          const success = (operation) => {
            const focus = policyControlId({ serverId, tool, action });
            if (!wantsJson) return redirect(res, `/permissions?saved=1&focus=${encodeURIComponent(focus)}`);
            const policies = store.snapshot().appPolicies.filter((item) => item.accountId === account.id);
            const setting = getPolicySetting({ policies, accountId: account.id, serverId, tool, action });
            const sourceLabel = registryViews.inheritedPolicyLabel(setting, serverId);
            return json(res, 200, {
              ok: true,
              operation,
              focus,
              scope: { serverId },
              tool,
              action,
              setting: { mode: setting.mode, source: setting.source, category: setting.category, exactOverride: setting.exactOverride, inherited: setting.inherited, policyId: setting.policy?.id ?? null, parentMode: setting.parent?.mode ?? null },
              sourceLabel,
              overrideCount: policies.filter((item) => (item.serverId ?? null) === serverId).length,
            });
          };
          const missingServer = () => wantsJson
            ? json(res, 404, { ok: false, error: "server_not_found", message: "This server is not available to your account." })
            : json(res, 404, { error: "server_not_found" });
          try {
            if (form.operation === "reset") {
              const reset = await accessPolicy.removePolicy({ accountId: account.id, serverId, tool, action });
              return reset ? success("reset") : missingServer();
            }
            if (!privilegeAuthOkay(session, accountRecord, currentTime)) return wantsJson
              ? json(res, 403, { ok: false, error: "strong_auth_required", message: "Confirm your identity with a passkey or authenticator app before changing sensitive access." })
              : confirmFirst(res, accountRecord, "/permissions");
            const updated = await accessPolicy.setPolicy({ accountId: account.id, serverId, tool, action, mode: String(form.mode ?? ""), acknowledgeSshRisk: form.acknowledgeSshRisk === "1" });
            return updated ? success("save") : missingServer();
          } catch (error) {
            const message = error?.code === "SSH_RISK_ACKNOWLEDGEMENT_REQUIRED"
              ? "Confirm the SSH risk acknowledgement before permitting SSH."
              : error?.code === "INVALID_POLICY"
                ? "That permission setting could not be saved. Review the selected access and try again."
                : null;
            if (message) return wantsJson
              ? json(res, Number(error.status) || 400, { ok: false, error: error.code, message })
              : redirect(res, `/permissions?policy_error=${encodeURIComponent(message)}`);
            throw error;
          }
        }
        if (nativeApprovalMatch) {
          if (form.decision === "approve" && !privilegeAuthOkay(session, accountRecord, currentTime)) return confirmFirst(res, accountRecord, url.pathname);
          const decided = await nativeApprovals.decide({ accountId: account.id, opaque: nativeApprovalMatch[1], decision: form.decision, confirm: form.confirm, confirmation: form.confirmation });
          return decided ? html(res, registryViews.renderNativeApproval({ account, csrf: sessionCsrf, result: form.decision })) : json(res, 409, { error: "confirmation_unavailable_or_invalid" });
        }
        if (approvalMatch) {
          if (form.decision === "approve" && !privilegeAuthOkay(session, accountRecord, currentTime)) return confirmFirst(res, accountRecord, url.pathname);
          const decided = await accessPolicy.decideBrowserApproval({ accountId: account.id, opaque: approvalMatch[1], decision: form.decision === "approve" ? "approved" : "denied" });
          return decided ? redirect(res, "/chatgpt") : json(res, 404, { error: "approval_not_found" });
        }
        if (url.pathname === "/chatgpt/ssh") {
          if (!accountSsh) return json(res, 503, { error: "account_ssh_unavailable" });
          const connectionId = String(form.connectionId ?? "").toLowerCase();
          const connection = store.snapshot().connections.find((item) => item.id === connectionId && item.accountId === account.id && item.status === "active");
          if (!connection) return json(res, 404, { error: "server_not_found" });
          const sshAccount = { ...account, sessionVersion: accountRecord.sessionVersion };
          try {
            if (["request", "refresh"].includes(String(form.operation ?? "")) && !privilegeAuthOkay(session, accountRecord, currentTime)) return confirmFirst(res, accountRecord, "/ssh");
            if (form.operation === "request") await accountSsh.request({ account: sshAccount, connectionId, unixUser: text(form.unixUser, 64) });
            else if (form.operation === "refresh") {
              const authorizationId = String(form.authorizationId ?? "");
              const before = store.snapshot().accountSshAuthorizations.find((item) => item.id === authorizationId && item.accountId === account.id && item.connectionId === connectionId);
              const refreshed = await accountSsh.refresh({ account: sshAccount, connectionId, authorizationId });
              if (!["approved", "active"].includes(before?.status) && ["approved", "active"].includes(refreshed?.status)) await accessPolicy.setPolicy({ accountId: account.id, serverId: connectionId, tool: "panelavo_ssh_command", mode: "ask" });
            }
            else if (form.operation === "revoke") await accountSsh.revoke({ account: sshAccount, connectionId, authorizationId: String(form.authorizationId ?? "") });
            else return json(res, 400, { error: "invalid_operation" });
            return redirect(res, `/ssh?ssh=${encodeURIComponent("Account SSH request updated.")}`);
          } catch (error) {
            return redirect(res, `/ssh?ssh=${encodeURIComponent(text(error?.message, 240) || "Account SSH could not be updated.")}`);
          }
        }
        if (account.role !== "owner") return json(res, 403, { error: "forbidden" });
        if (!privilegeAuthOkay(session, accountRecord, currentTime)) return confirmFirst(res, accountRecord, "/admin");
        return await handleAdmin({ res, url, form, store, secret: config.sessionSecret, views, csrfToken: sessionCsrf, account });
      }
      return json(res, 404, { error: "not_found" });
    } catch (error) {
      if (error?.status) return json(res, error.status, { error: error.status === 413 ? "request_too_large" : "invalid_request" });
      console.error("Registry request failed", error);
      return json(res, 500, { error: "internal_error" });
    }
  });
  server.on("close", () => { void pluginMcp.close(); cloudManagement.stopSync?.(); });
  // Server state, nicknames and uptime come from this background sync, never from page views.
  server.startServerSync = () => cloudManagement.startSync?.();
  return server;
}

function html(res, content, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(content);
}

async function handleAdmin({ res, url, form, store, secret, views, csrfToken, account }) {
  // Remove a server no account uses any more from the owner's list. Its passive
  // registration stops (the server's report token no longer works); events stay.
  const installationMatch = url.pathname.match(/^\/admin\/installations\/([0-9a-f-]+)\/remove$/i);
  if (installationMatch && UUID.test(installationMatch[1])) {
    const id = installationMatch[1].toLowerCase();
    const result = await store.mutate((state) => {
      if (state.connections.some((item) => item.installationId === id && !item.removedAt)) return "in_use";
      const installation = state.installations.find((item) => item.id === id && !item.removedAt);
      if (!installation) return "not_found";
      const at = nowIso();
      Object.assign(installation, { status: "disconnected", tokenHash: null, disconnectedAt: installation.disconnectedAt ?? at, removedAt: at, updatedAt: at });
      event(state, "installation.removed", { clientId: installation.clientId, installationId: id, byOwner: true });
      return "ok";
    });
    if (result === "ok") return redirect(res, "/admin");
    return json(res, result === "in_use" ? 409 : 404, { error: result });
  }
  const reportMatch = url.pathname.match(/^\/admin\/reports\/([0-9a-f-]+)$/i);
  if (reportMatch && UUID.test(reportMatch[1])) {
    if (!["received", "resolved"].includes(form.status)) return json(res, 400, { error: "invalid_request" });
    const updated = await store.mutate((state) => {
      const report = state.feedbackReports.find((item) => item.id === reportMatch[1].toLowerCase());
      if (report) report.status = form.status;
      return Boolean(report);
    });
    return updated ? redirect(res, "/admin#feedback-heading") : json(res, 404, { error: "not_found" });
  }
  if (url.pathname === "/admin/clients") {
    const name = text(form.name, 100);
    if (!name) return json(res, 400, { error: "name_required" });
    await store.mutate((state) => {
      const at = nowIso();
      const client = { id: randomUUID(), name, reference: text(form.reference, 100), contact: text(form.contact, 160), notes: text(form.notes, 4000), status: "active", createdAt: at, updatedAt: at };
      state.clients.push(client); event(state, "client.created", { clientId: client.id });
    });
    return redirect(res, "/admin");
  }
  const clientMatch = url.pathname.match(/^\/admin\/clients\/([0-9a-f-]+)(\/delete|\/invites)?$/i);
  if (clientMatch && UUID.test(clientMatch[1])) {
    const clientId = clientMatch[1].toLowerCase();
    if (clientMatch[2] === "/delete") {
      const deleted = await store.mutate((state) => {
        const exists = state.clients.some((item) => item.id === clientId);
        if (!exists) return false;
        const installationIds = new Set(state.installations.filter((item) => item.clientId === clientId).map((item) => item.id));
        state.clients = state.clients.filter((item) => item.id !== clientId);
        state.installations = state.installations.filter((item) => item.clientId !== clientId);
        state.invites = state.invites.filter((item) => item.clientId !== clientId);
        state.events = state.events.filter((item) => item.accountId || item.connectionId || (item.clientId !== clientId && !installationIds.has(item.installationId)));
        return true;
      });
      return deleted ? redirect(res, "/admin") : json(res, 404, { error: "not_found" });
    }
    if (clientMatch[2] === "/invites") {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const raw = randomBytes(12);
      const chars = Array.from(raw, (byte) => alphabet[byte % alphabet.length]).join("");
      const code = `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
      const expiresAt = new Date(Date.now() + INVITE_AGE_MS).toISOString();
      const created = await store.mutate((state) => {
        if (!state.clients.some((item) => item.id === clientId)) return false;
        const at = nowIso();
        state.invites.push({ id: randomUUID(), clientId, codeHash: inviteHash(secret, code), createdAt: at, expiresAt, consumedAt: null, installationId: null, tokenHash: null });
        event(state, "invite.created", { clientId });
        return true;
      });
      if (!created) return json(res, 404, { error: "not_found" });
      const state = store.snapshot();
      return html(res, views.renderOwner(ownerViewModel(state, account, csrfToken, { clientId, code, expiresAt })));
    }
    const updated = await store.mutate((state) => {
      const client = state.clients.find((item) => item.id === clientId);
      if (!client) return false;
      const name = text(form.name, 100);
      if (!name) return false;
      Object.assign(client, { name, reference: text(form.reference, 100), contact: text(form.contact, 160), notes: text(form.notes, 4000), status: form.status === "retired" ? "retired" : "active", updatedAt: nowIso() });
      event(state, "client.updated", { clientId }); return true;
    });
    return updated ? redirect(res, "/admin") : json(res, 404, { error: "not_found" });
  }
  const installMatch = url.pathname.match(/^\/admin\/installations\/([0-9a-f-]+)\/status$/i);
  if (installMatch && UUID.test(installMatch[1])) {
    const id = installMatch[1].toLowerCase();
    const status = form.status === "retired" ? "retired" : "active";
    const updated = await store.mutate((state) => {
      const installation = state.installations.find((item) => item.id === id);
      if (!installation) return "missing";
      if (installation.status === "disconnected" || installation.disconnectedAt || !installation.tokenHash) return "disconnected";
      installation.status = status; installation.updatedAt = nowIso();
      event(state, `installation.${status}`, { clientId: installation.clientId, installationId: id }); return "updated";
    });
    if (updated === "updated") return redirect(res, "/admin");
    return json(res, updated === "disconnected" ? 409 : 404, { error: updated === "disconnected" ? "disconnected" : "not_found" });
  }
  return json(res, 404, { error: "not_found" });
}

async function handlePublicApi({ req, res, url, store, secret, lookupRegion, requestIp }) {
  if (req.method === "POST" && url.pathname === "/api/v1/installations/register") {
    const data = await body(req, "json");
    if (!exactObject(data, ["code", "installationId", "token", "version", "serverIp?", "label?"]) || typeof data.code !== "string" || typeof data.installationId !== "string" || typeof data.token !== "string" || typeof data.version !== "string" || data.version.length > 64 || !INVITE.test(data.code) || !UUID.test(data.installationId) || !TOKEN.test(data.token) || !VERSION.test(data.version) || ("serverIp" in data && (typeof data.serverIp !== "string" || !isPublicIp(data.serverIp))) || ("label" in data && (typeof data.label !== "string" || data.label.trim().length > 80))) {
      return json(res, 400, { error: "invalid_request" });
    }
    const id = data.installationId.toLowerCase();
    const reportHash = tokenHash(secret, data.token);
    const result = await store.mutate((state) => {
      const codeHash = inviteHash(secret, data.code);
      const invite = state.invites.find((item) => equal(item.codeHash, codeHash));
      if (!invite) return "invalid";
      if (invite.consumedAt) {
        const installation = state.installations.find((item) => item.id === id);
        if (invite.installationId !== id || !equal(invite.tokenHash, reportHash) || !installation || !equal(installation.tokenHash, reportHash) || installation.disconnectedAt) return "invalid";
        const metadata = publicServerMetadata(data.serverIp, requestIp, lookupRegion);
        applyServerMetadata(state, installation, metadata);
        installation.updatedAt = nowIso();
        return "ok";
      }
      if (new Date(invite.expiresAt).getTime() < Date.now()) return "invalid";
      if (state.installations.some((item) => item.id === id && !item.removedAt)) return "conflict";
      // A registration the owner removed comes back with a new code.
      state.installations = state.installations.filter((item) => item.id !== id);
      const at = nowIso();
      const metadata = publicServerMetadata(data.serverIp, requestIp, lookupRegion);
      state.installations.push({ id, clientId: invite.clientId, version: data.version, tokenHash: reportHash, status: "active", registeredAt: at, lastReportAt: at, disconnectedAt: null, updatedAt: at, serverIp: metadata?.serverIp ?? null, region: metadata?.region ?? null });
      invite.consumedAt = at; invite.installationId = id; invite.tokenHash = reportHash;
      event(state, "installation.registered", { clientId: invite.clientId, installationId: id, version: data.version });
      return "ok";
    });
    return result === "ok" ? json(res, 200, { ok: true }) : json(res, result === "conflict" ? 409 : 400, { error: result === "conflict" ? "installation_exists" : "invalid_code" });
  }

  const match = url.pathname.match(/^\/api\/v1\/installations\/([0-9a-f-]+)(\/reports|\/disconnect|\/feedback)?$/i);
  if (!match || !UUID.test(match[1])) return json(res, 404, { error: "not_found" });
  const id = match[1].toLowerCase();
  const auth = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/);
  if (!auth) return json(res, 401, { error: "unauthorized" });
  const requestHash = tokenHash(secret, auth[1]);

  if (req.method === "POST" && match[2] === "/feedback") {
    const installation = store.snapshot().installations.find((item) => item.id === id && equal(item.tokenHash, requestHash));
    if (!installation) return json(res, 401, { error: "unauthorized" });
    if (installation.status !== "active" || installation.disconnectedAt) return json(res, 409, { error: "inactive" });
    const parsed = installationFeedbackSchema.safeParse(await body(req, "json", 64 * 1024));
    if (!parsed.success) return json(res, 400, { error: "invalid_request" });
    try {
      const report = await submitFeedback({ store, input: parsed.data, authorize: (state) => {
        const current = state.installations.find((item) => item.id === id && equal(item.tokenHash, requestHash));
        if (!current) throw Object.assign(new Error("unauthorized"), { status: 401 });
        if (current.status !== "active" || current.disconnectedAt) throw Object.assign(new Error("inactive"), { status: 409 });
        return { installationId: id, source: "native-panel" };
      } });
      return json(res, 200, report);
    } catch (error) {
      if (error?.status === 429) return json(res, 429, { error: "report_rate_limited" });
      throw error;
    }
  }

  if (req.method === "POST" && match[2] === "/reports") {
    const data = await body(req, "json");
    if (!exactObject(data, ["version", "serverIp?"]) || typeof data.version !== "string" || data.version.length > 64 || !VERSION.test(data.version) || ("serverIp" in data && (typeof data.serverIp !== "string" || !isPublicIp(data.serverIp)))) return json(res, 400, { error: "invalid_request" });
    const accepted = await store.mutate((state) => {
      const installation = state.installations.find((item) => item.id === id);
      if (!installation || !equal(installation.tokenHash, requestHash)) return "unauthorized";
      if (installation.status !== "active" || installation.disconnectedAt) return "inactive";
      const at = nowIso();
      if (installation.version !== data.version) event(state, "installation.version_changed", { clientId: installation.clientId, installationId: id, fromVersion: installation.version, version: data.version });
      const metadata = publicServerMetadata(data.serverIp, requestIp, lookupRegion);
      applyServerMetadata(state, installation, metadata);
      installation.version = data.version; installation.lastReportAt = at; installation.updatedAt = at;
      return "ok";
    });
    if (accepted === "ok") return json(res, 200, { ok: true });
    return json(res, accepted === "inactive" ? 409 : 401, { error: accepted });
  }
  if (req.method === "POST" && match[2] === "/disconnect") {
    const data = await body(req, "json");
    if (!exactObject(data, [])) return json(res, 400, { error: "invalid_request" });
    const disconnected = await store.mutate((state) => {
      const installation = state.installations.find((item) => item.id === id && equal(item.tokenHash, requestHash));
      if (!installation) return false;
      const at = nowIso(); installation.status = "disconnected"; installation.disconnectedAt = at; installation.updatedAt = at; installation.tokenHash = null;
      state.invites.forEach((invite) => { if (invite.installationId === id) invite.tokenHash = null; });
      event(state, "installation.disconnected", { clientId: installation.clientId, installationId: id });
      return true;
    });
    return disconnected ? json(res, 200, { ok: true }) : json(res, 401, { error: "unauthorized" });
  }
  if (req.method === "DELETE" && !match[2]) {
    const erased = await store.mutate((state) => {
      const installation = state.installations.find((item) => item.id === id && equal(item.tokenHash, requestHash));
      if (!installation) return false;
      state.installations = state.installations.filter((item) => item.id !== id);
      state.invites = state.invites.filter((item) => item.installationId !== id);
      state.events = state.events.filter((item) => item.accountId || item.connectionId || item.installationId !== id);
      event(state, "installation.erased", { clientId: installation.clientId });
      return true;
    });
    return erased ? json(res, 200, { ok: true }) : json(res, 401, { error: "unauthorized" });
  }
  return json(res, 405, { error: "method_not_allowed" });
}

export async function startRegistry() {
  const server = await createRegistryServer();
  const port = Number.parseInt(process.env.PORT ?? "10444", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT is invalid");
  server.listen(port, "127.0.0.1", () => console.log(`Panelavo registry listening on 127.0.0.1:${port}`));
  server.startServerSync();
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await startRegistry();
