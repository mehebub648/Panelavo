import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { chmod, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isIP } from "node:net";
import { normalizeConnectionLabel } from "./accounts.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const CODE_AGE_MS = 60_000;
const TOKEN_AGE_SECONDS = 120;
const SERVER_LIST_SCOPE = "panelavo:servers:read";
const SERVER_LABEL_SCOPE = "panelavo:servers:labels";
const SERVER_LIST_GRANT_AGE_MS = 12 * 60 * 60 * 1000;
const SERVER_LIST_TOKEN = /^psl_[A-Za-z0-9_-]{43}$/;
const MAX_FORM = 16 * 1024;
const AUTHORIZE_KEYS = new Set([
  "client_id", "redirect_uri", "response_type", "scope", "state", "nonce",
  "code_challenge", "code_challenge_method", "panelavo_user_id",
  "panelavo_installation_id", "panelavo_connection_id",
]);

const escapeHtml = (value) => String(value ?? "")
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#39;");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const bounded = (value, min, max) => typeof value === "string" && value.length >= min && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

function canonicalHttpsOrigin(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && !url.username && !url.password && !isIP(url.hostname) && url.hostname.includes(".") && url.origin === value ? value : null;
  } catch { return null; }
}

function readScope(value) {
  if (value === "openid") return { value, serverList: false, editLabels: false };
  if (value === `openid ${SERVER_LIST_SCOPE}`) return { value, serverList: true, editLabels: false };
  if (value === `openid ${SERVER_LIST_SCOPE} ${SERVER_LABEL_SCOPE}`) return { value, serverList: true, editLabels: true };
  return null;
}

export function validateAuthorizationRequest(url, origin) {
  if (!(url instanceof URL) || url.origin !== origin || url.pathname !== "/sso/authorize") throw new Error("invalid_authorization_request");
  for (const key of url.searchParams.keys()) {
    if (!AUTHORIZE_KEYS.has(key) || url.searchParams.getAll(key).length !== 1) throw new Error("invalid_authorization_request");
  }
  const clientId = canonicalHttpsOrigin(url.searchParams.get("client_id"));
  const redirectUri = url.searchParams.get("redirect_uri");
  const state = url.searchParams.get("state");
  const nonce = url.searchParams.get("nonce");
  const codeChallenge = url.searchParams.get("code_challenge");
  const userId = url.searchParams.get("panelavo_user_id");
  const installationId = url.searchParams.get("panelavo_installation_id");
  const connectionId = url.searchParams.get("panelavo_connection_id");
  const scope = readScope(url.searchParams.get("scope"));
  if (
    !clientId || redirectUri !== `${clientId}/api/auth/panelavo/callback` ||
    url.searchParams.get("response_type") !== "code" || !scope ||
    !bounded(state, 8, 512) || !bounded(nonce, 8, 256) ||
    !BASE64URL_43.test(codeChallenge ?? "") || url.searchParams.get("code_challenge_method") !== "S256" ||
    (userId !== null && !bounded(userId, 1, 200)) || !UUID.test(installationId ?? "") ||
    (connectionId !== null && !UUID.test(connectionId))
  ) throw new Error("invalid_authorization_request");
  return { clientId, redirectUri, state, nonce, codeChallenge, userId, installationId: installationId.toLowerCase(), connectionId: connectionId?.toLowerCase() ?? null, scope: scope.value, serverList: scope.serverList, editLabels: scope.editLabels };
}

export function safeSsoReturnPath(value, origin) {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value, origin);
    validateAuthorizationRequest(url, origin);
    return `${url.pathname}${url.search}`;
  } catch { return null; }
}

async function readForm(req) {
  if (!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) throw Object.assign(new Error("invalid_request"), { status: 415 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FORM) throw Object.assign(new Error("invalid_request"), { status: 413 });
    chunks.push(chunk);
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  const allowed = new Set(["grant_type", "code", "redirect_uri", "client_id", "code_verifier"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) throw Object.assign(new Error("invalid_request"), { status: 400 });
  return Object.fromEntries(params);
}

async function readJson(req) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw Object.assign(new Error("invalid_request"), { status: 415 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FORM) throw Object.assign(new Error("invalid_request"), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("invalid_request"), { status: 400 }); }
}

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", pragma: "no-cache" });
  res.end(JSON.stringify(value));
}

function bearerToken(req) {
  const value = req.headers.authorization;
  if (typeof value !== "string") return null;
  const match = value.match(/^Bearer (psl_[A-Za-z0-9_-]{43})$/);
  return match?.[1] ?? null;
}

function publicServer(connection, includeLabel = false) {
  const origin = canonicalHttpsOrigin(connection.origin);
  if (!origin) return null;
  return {
    id: connection.id,
    origin,
    serverIp: typeof connection.serverIp === "string" ? connection.serverIp : null,
    region: typeof connection.region === "string" ? connection.region : null,
    localUsername: typeof connection.remoteUser?.username === "string" ? connection.remoteUser.username : null,
    status: connection.status === "reauthorize" ? "reauthorize" : "active",
    ...(includeLabel ? { label: normalizeConnectionLabel(connection.label) ?? null } : {}),
  };
}

function redirect(res, location) {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

function localError(res, status, message) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Panelavo sign-in</title><body><main><h1>Panelavo sign-in could not continue</h1><p>${escapeHtml(message)}</p><p><a href="/dashboard">Return to My servers</a></p></main></body></html>`);
}

function redirectError(res, request, error, description) {
  const callback = new URL(request.redirectUri);
  callback.searchParams.set("error", error);
  callback.searchParams.set("error_description", description.slice(0, 200));
  callback.searchParams.set("state", request.state);
  redirect(res, callback.toString());
}

function signingMaterial(record) {
  if (!record || record.version !== 1 || typeof record.privateKeyPem !== "string") throw new Error("Panelavo SSO signing key is invalid");
  const privateKey = createPrivateKey(record.privateKeyPem);
  const publicJwk = privateKey.asymmetricKeyType === "rsa" ? privateKey.export({ format: "jwk" }) : null;
  if (!publicJwk?.n || !publicJwk?.e) throw new Error("Panelavo SSO signing key must be RSA");
  const kid = hash(`${publicJwk.n}.${publicJwk.e}`).slice(0, 32);
  return {
    privateKey,
    publicJwk: { kty: "RSA", n: publicJwk.n, e: publicJwk.e, alg: "RS256", use: "sig", kid },
    kid,
  };
}

async function writePrivateJson(path, value) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700).catch(() => {});
  const temporary = join(directory, `.panelavo-sso-${process.pid}-${Date.now()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await file.sync();
  } finally { await file.close(); }
  await chmod(temporary, 0o600).catch(() => {});
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => {});
  const directoryHandle = await open(directory, "r").catch(() => null);
  if (directoryHandle) {
    try { await directoryHandle.sync().catch((error) => { if (process.platform !== "win32") throw error; }); }
    finally { await directoryHandle.close(); }
  }
}

async function loadSigningKey(path) {
  try {
    const material = signingMaterial(JSON.parse(await readFile(path, "utf8")));
    await chmod(path, 0o600).catch(() => {});
    return material;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  await writePrivateJson(path, { version: 1, privateKeyPem, createdAt: new Date().toISOString() });
  return signingMaterial({ version: 1, privateKeyPem });
}

function jwt(material, claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: material.kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), material.privateKey).toString("base64url")}`;
}

function liveSession(state, account, session) {
  if (!account || !session || session.accountId !== account.id || !Number.isInteger(session.sessionVersion)) return null;
  return state.accounts.find((candidate) => candidate.id === account.id && candidate.sessionVersion === session.sessionVersion) ?? null;
}

function eligibleConnections(state, accountId, request) {
  return state.connections.filter((connection) =>
    connection.accountId === accountId && connection.status === "active" && connection.encryptedCredentials &&
    connection.origin === request.clientId && connection.installationId?.toLowerCase() === request.installationId &&
    (!request.userId || connection.remoteUser?.id === request.userId) && (!request.connectionId || connection.id === request.connectionId));
}

function picker(res, url, request, connections) {
  const links = connections.map((connection) => {
    const selected = new URL(url);
    selected.searchParams.set("panelavo_connection_id", connection.id);
    return `<li><a href="${escapeHtml(`${selected.pathname}${selected.search}`)}">Continue with ${escapeHtml(connection.remoteUser?.username || request.userId)} on ${escapeHtml(connection.origin)}</a><br><small>Installation ${escapeHtml(connection.installationId)}</small></li>`;
  }).join("");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Choose a Panelavo connection</title><body><main><h1>Choose the server connection</h1><p>Continue only with the local Panelavo account you selected on your server.</p><ul>${links}</ul><p><a href="/dashboard">Cancel</a></p></main></body></html>`);
}

export async function createSsoProvider({ store, origin, keyPath, connectionClientId }) {
  if (canonicalHttpsOrigin(origin) !== origin) throw new Error("SSO origin must be an exact HTTPS origin");
  if (!keyPath) throw new Error("SSO keyPath is required");
  const material = await loadSigningKey(keyPath);
  const discovery = {
    issuer: origin,
    authorization_endpoint: `${origin}/sso/authorize`,
    token_endpoint: `${origin}/sso/token`,
    jwks_uri: `${origin}/sso/jwks`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["openid", SERVER_LIST_SCOPE, SERVER_LABEL_SCOPE],
    claims_supported: ["iss", "aud", "sub", "nonce", "iat", "exp", "auth_time", "preferred_username", "panelavo_user_id", "panelavo_installation_id", "panelavo_connection_id", "panelavo_mcp_client_id"],
  };

  const serverListContext = (state, token) => {
    const grant = state.serverListGrants.find((candidate) => candidate.tokenHash === hash(token) && candidate.expiresAt > Date.now());
    const account = grant ? state.accounts.find((candidate) => candidate.id === grant.accountId && candidate.sessionVersion === grant.sessionVersion) : null;
    let source = null;
    try {
      source = grant && account ? state.connections.find((candidate) =>
        candidate.id === grant.sourceConnectionId && candidate.accountId === grant.accountId &&
        candidate.status === "active" && candidate.encryptedCredentials &&
        candidate.origin === grant.origin && candidate.installationId === grant.installationId &&
        candidate.remoteUser?.id === grant.userId && connectionClientId?.(candidate) === grant.mcpClientId) : null;
    } catch {
      source = null;
    }
    return grant && account && source ? { grant, account, source } : null;
  };

  return {
    async handle(req, res, url, context = {}) {
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        json(res, 200, discovery); return true;
      }
      if (req.method === "GET" && url.pathname === "/sso/jwks") {
        json(res, 200, { keys: [material.publicJwk] }); return true;
      }
      const labelMatch = url.pathname.match(/^\/api\/account\/servers\/([0-9a-f-]{36})\/label$/i);
      if (labelMatch) {
        if (req.method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
        const token = bearerToken(req);
        if (!token || !SERVER_LIST_TOKEN.test(token)) { json(res, 401, { error: "invalid_token" }); return true; }
        const initial = serverListContext(store.snapshot(), token);
        if (!initial) { json(res, 401, { error: "invalid_token" }); return true; }
        if (initial.grant.canEditLabels !== true) { json(res, 403, { error: "insufficient_scope" }); return true; }
        let data;
        try { data = await readJson(req); }
        catch (error) { json(res, error.status ?? 400, { error: "invalid_request" }); return true; }
        if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1 || !("label" in data)) { json(res, 400, { error: "invalid_label" }); return true; }
        const label = data.label === null ? null : normalizeConnectionLabel(data.label);
        if (label === undefined) { json(res, 400, { error: "invalid_label" }); return true; }
        const connectionId = labelMatch[1].toLowerCase();
        const changed = await store.mutate((state) => {
          const authorized = serverListContext(state, token);
          if (!authorized) return { error: "invalid_token" };
          if (authorized.grant.canEditLabels !== true) return { error: "insufficient_scope" };
          const connection = state.connections.find((candidate) => candidate.id === connectionId && candidate.accountId === authorized.account.id);
          if (!connection) return { error: "not_found" };
          const previous = normalizeConnectionLabel(connection.label) ?? null;
          if (label === null) delete connection.label;
          else connection.label = label;
          if (previous !== label) state.events.push({ id: randomUUID(), type: "server.label_changed", at: new Date().toISOString(), accountId: authorized.account.id, connectionId, installationId: connection.installationId ?? null, fromLabel: previous, label });
          return { label };
        });
        if (changed.error) json(res, changed.error === "invalid_token" ? 401 : changed.error === "insufficient_scope" ? 403 : 404, { error: changed.error });
        else json(res, 200, changed);
        return true;
      }
      if (url.pathname === "/api/account/servers") {
        if (req.method !== "GET") { json(res, 405, { error: "method_not_allowed" }); return true; }
        const token = bearerToken(req);
        if (!token || !SERVER_LIST_TOKEN.test(token)) { json(res, 401, { error: "invalid_token" }); return true; }
        const value = store.snapshot();
        const authorized = serverListContext(value, token);
        if (!authorized) { json(res, 401, { error: "invalid_token" }); return true; }
        const { grant, account, source } = authorized;
        const includeLabel = req.headers["x-panelavo-account-servers-version"] === "2";
        const servers = value.connections
          .filter((candidate) => candidate.accountId === account.id && candidate.status !== "disconnected")
          .map((candidate) => publicServer(candidate, includeLabel)).filter(Boolean);
        json(res, 200, {
          subject: account.id,
          username: account.username,
          source: {
            connectionId: source.id,
            origin: source.origin,
            installationId: source.installationId,
            userId: source.remoteUser.id,
          },
          expiresAt: grant.expiresAt,
          servers,
        });
        return true;
      }
      if (url.pathname === "/sso/authorize") {
        if (req.method !== "GET") { json(res, 405, { error: "invalid_request" }); return true; }
        let request;
        try { request = validateAuthorizationRequest(url, origin); }
        catch { localError(res, 400, "The server sent an invalid sign-in request."); return true; }
        const returnPath = `${url.pathname}${url.search}`;
        if (!context.account || !context.session) {
          redirect(res, `/login?next=${encodeURIComponent(returnPath)}`); return true;
        }
        const state = store.snapshot();
        const account = liveSession(state, context.account, context.session);
        if (!account) { redirect(res, `/login?next=${encodeURIComponent(returnPath)}`); return true; }
        const connections = eligibleConnections(state, account.id, request);
        if (!connections.length) {
          redirectError(res, request, "access_denied", "No active matching Panelavo connection is authorized for this account."); return true;
        }
        if (connections.length > 1 && !request.connectionId) {
          picker(res, url, request, connections); return true;
        }
        const connection = connections[0];
        const code = randomBytes(32).toString("base64url");
        const at = Date.now();
        const authorized = await store.mutate((draft) => {
          const currentAccount = liveSession(draft, context.account, context.session);
          const currentConnection = currentAccount ? eligibleConnections(draft, currentAccount.id, { ...request, connectionId: connection.id })[0] : null;
          if (!currentAccount || !currentConnection) return false;
          draft.ssoCodes = draft.ssoCodes.filter((candidate) => candidate.expiresAt > at);
          const ownedCodes = draft.ssoCodes.filter((candidate) => candidate.accountId === currentAccount.id).sort((left, right) => left.createdAt - right.createdAt);
          for (const stale of ownedCodes.slice(0, Math.max(0, ownedCodes.length - 19))) {
            const index = draft.ssoCodes.findIndex((candidate) => candidate.codeHash === stale.codeHash);
            if (index >= 0) draft.ssoCodes.splice(index, 1);
          }
          if (draft.ssoCodes.length >= 10_000) draft.ssoCodes.splice(0, draft.ssoCodes.length - 9_999);
          draft.ssoCodes.push({
            codeHash: hash(code), accountId: currentAccount.id, sessionVersion: currentAccount.sessionVersion,
            clientId: request.clientId, redirectUri: request.redirectUri, nonce: request.nonce,
            codeChallenge: request.codeChallenge, connectionId: currentConnection.id,
            installationId: request.installationId, userId: currentConnection.remoteUser.id,
            scope: request.scope,
            sessionExpiresAt: Number.isInteger(context.session.exp) ? context.session.exp * 1000 : at + SERVER_LIST_GRANT_AGE_MS,
            authTime: Number.isInteger(context.session.authTime) ? context.session.authTime : null,
            createdAt: at, expiresAt: at + CODE_AGE_MS,
          });
          return true;
        });
        if (!authorized) {
          redirectError(res, request, "access_denied", "The Panelavo connection changed before sign-in completed."); return true;
        }
        const callback = new URL(request.redirectUri);
        callback.searchParams.set("code", code);
        callback.searchParams.set("state", request.state);
        redirect(res, callback.toString());
        return true;
      }
      if (url.pathname === "/sso/token") {
        if (req.method !== "POST") { json(res, 405, { error: "invalid_request" }); return true; }
        let form;
        try { form = await readForm(req); }
        catch (error) { json(res, error.status ?? 400, { error: "invalid_request" }); return true; }
        const clientId = canonicalHttpsOrigin(form.client_id);
        if (form.grant_type !== "authorization_code" || !clientId || form.redirect_uri !== `${clientId}/api/auth/panelavo/callback` || !BASE64URL_43.test(form.code_verifier ?? "") || !BASE64URL_43.test(form.code ?? "")) {
          json(res, 400, { error: "invalid_grant" }); return true;
        }
        const at = Date.now();
        const consumed = await store.mutate((draft) => {
          const codeHash = hash(form.code);
          const index = draft.ssoCodes.findIndex((candidate) => candidate.codeHash === codeHash);
          if (index < 0) return null;
          const record = draft.ssoCodes[index];
          const challenge = createHash("sha256").update(form.code_verifier).digest("base64url");
          const account = draft.accounts.find((candidate) => candidate.id === record.accountId && candidate.sessionVersion === record.sessionVersion);
          const connection = draft.connections.find((candidate) => candidate.id === record.connectionId && candidate.accountId === record.accountId && candidate.status === "active" && candidate.encryptedCredentials && candidate.origin === record.clientId && candidate.installationId?.toLowerCase() === record.installationId && candidate.remoteUser?.id === record.userId);
          if (record.expiresAt <= at || record.clientId !== clientId || record.redirectUri !== form.redirect_uri || challenge !== record.codeChallenge || !account || !connection) return null;
          draft.ssoCodes.splice(index, 1);
          const mcpClientId = connectionClientId?.(connection);
          if (!bounded(mcpClientId, 1, 500)) return null;
          let serverListToken = null;
          let serverListExpiresAt = null;
          if (record.scope === `openid ${SERVER_LIST_SCOPE}` || record.scope === `openid ${SERVER_LIST_SCOPE} ${SERVER_LABEL_SCOPE}`) {
            const expiresAt = Math.min(at + SERVER_LIST_GRANT_AGE_MS, record.sessionExpiresAt);
            if (Number.isSafeInteger(expiresAt) && expiresAt > at) {
              serverListToken = `psl_${randomBytes(32).toString("base64url")}`;
              serverListExpiresAt = expiresAt;
              draft.serverListGrants = draft.serverListGrants.filter((grant) => grant.expiresAt > at);
              const sameSource = draft.serverListGrants
                .filter((grant) => grant.accountId === account.id && grant.sourceConnectionId === connection.id)
                .sort((left, right) => left.createdAt - right.createdAt);
              for (const stale of sameSource.slice(0, Math.max(0, sameSource.length - 2))) {
                const staleIndex = draft.serverListGrants.findIndex((grant) => grant.tokenHash === stale.tokenHash);
                if (staleIndex >= 0) draft.serverListGrants.splice(staleIndex, 1);
              }
              if (draft.serverListGrants.length >= 10_000) draft.serverListGrants.splice(0, draft.serverListGrants.length - 9_999);
              draft.serverListGrants.push({
                tokenHash: hash(serverListToken),
                accountId: account.id,
                sessionVersion: account.sessionVersion,
                sourceConnectionId: connection.id,
                origin: connection.origin,
                installationId: connection.installationId,
                userId: connection.remoteUser.id,
                mcpClientId,
                ...(record.scope === `openid ${SERVER_LIST_SCOPE} ${SERVER_LABEL_SCOPE}` ? { canEditLabels: true } : {}),
                createdAt: at,
                expiresAt,
              });
            }
          }
          return { record, account, mcpClientId, serverListToken, serverListExpiresAt };
        });
        if (!consumed) { json(res, 400, { error: "invalid_grant" }); return true; }
        const issuedAt = Math.floor(at / 1000);
        const claims = {
          iss: origin, aud: consumed.record.clientId, sub: consumed.account.id,
          nonce: consumed.record.nonce, iat: issuedAt, exp: issuedAt + TOKEN_AGE_SECONDS,
          preferred_username: consumed.account.username,
          panelavo_user_id: consumed.record.userId,
          panelavo_installation_id: consumed.record.installationId,
          panelavo_connection_id: consumed.record.connectionId,
          panelavo_mcp_client_id: consumed.mcpClientId,
        };
        if (Number.isInteger(consumed.record.authTime)) claims.auth_time = consumed.record.authTime;
        json(res, 200, {
          id_token: jwt(material, claims),
          access_token: randomBytes(32).toString("base64url"),
          token_type: "Bearer",
          expires_in: TOKEN_AGE_SECONDS,
          scope: consumed.record.scope ?? "openid",
          ...(consumed.serverListToken ? {
            panelavo_server_list_token: consumed.serverListToken,
            panelavo_server_list_expires_at: consumed.serverListExpiresAt,
          } : {}),
        });
        return true;
      }
      return false;
    },
  };
}
