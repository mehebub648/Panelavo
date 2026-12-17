import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { renderHandoff } from "./views.mjs";
import { readNickname } from "./accounts.mjs";
import { createClientMetadata, isMetadataClientId } from "./client-metadata.mjs";

const SCOPE = "panelavo:access";
const MAX_SHARED_GRANTS = 10;
const MAX_BODY = 16 * 1024;
const REQUEST_AGE = 5 * 60_000;
const CODE_AGE = 2 * 60_000;
const ACCESS_AGE = 15 * 60_000;
const GRANT_AGE = 30 * 86_400_000;
const MAX = { pluginClients: 500, pluginRequests: 2_000, pluginGrants: 5_000, pluginCodes: 2_000, pluginAccessTokens: 10_000, pluginRefreshTokens: 5_000, pluginRefreshFamilies: 5_000 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const OPAQUE = /^preq_[A-Za-z0-9_-]{43}$/;
const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const hash = (secret, kind, value) => createHmac("sha256", secret).update(`${kind}:${value}`).digest("base64url");
const equal = (left, right) => {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
const token = (prefix) => `${prefix}_${randomBytes(32).toString("base64url")}`;
const json = (res, status, value) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", pragma: "no-cache" }); res.end(JSON.stringify(value)); };
const redirect = (res, location) => { res.writeHead(303, { location, "cache-control": "no-store" }); res.end(); };
const oauthError = (res, status, error, description) => json(res, status, { error, ...(description ? { error_description: description } : {}) });

function canonicalOrigin(value) {
  if (typeof value !== "string") return null;
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.port && !isIP(url.hostname) && url.origin === value ? value : null; }
  catch { return null; }
}

function redirectUri(value) {
  if (typeof value !== "string" || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    return !url.hash && !url.username && !url.password && (url.protocol === "https:" || loopback) ? url.toString() : null;
  } catch { return null; }
}

// Exact match, except that an app on the user's computer may use any free port.
function redirectAllowed(registered, requested) {
  if (registered.includes(requested)) return true;
  const url = new URL(requested);
  return url.protocol === "http:" && registered.some((value) => {
    const item = new URL(value);
    return item.protocol === "http:" && item.hostname === url.hostname && item.pathname === url.pathname && item.search === url.search;
  });
}

// Refresh tokens are always issued, so the generic request for them is accepted and adds nothing.
const scopeAllowed = (value) => value === undefined || value === null || (typeof value === "string" && value.split(/\s+/).filter((item) => item && item !== "offline_access").join(" ") === SCOPE);

function cspFormActionOrigin(value) {
  try {
    const url = new URL(value);
    const origin = url.origin;
    if (!["https:", "http:"].includes(url.protocol) || origin === "null" || !/^[\x21-\x7e]+$/.test(origin) || /[\s'";,]/.test(origin)) return null;
    return origin;
  } catch { return null; }
}

async function read(req, type, allowed) {
  const expected = type === "json" ? "application/json" : "application/x-www-form-urlencoded";
  if (!req.headers["content-type"]?.startsWith(expected)) throw Object.assign(new Error("invalid_request"), { status: 415 });
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) throw Object.assign(new Error("invalid_request"), { status: 413 }); chunks.push(chunk); }
  let value;
  try { value = type === "json" ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") : new URLSearchParams(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("invalid_request"), { status: 400 }); }
  if (type === "form") {
    // OAuth requires unknown parameters to be ignored and known ones to be unique.
    for (const key of [...new Set(value.keys())]) { if (!allowed.has(key)) value.delete(key); else if (value.getAll(key).length !== 1) throw Object.assign(new Error("invalid_request"), { status: 400 }); }
    return Object.fromEntries(value);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error("invalid_request"), { status: 400 });
  return value;
}

function prune(state, now = Date.now()) {
  state.pluginRequests = state.pluginRequests.filter((item) => item.expiresAt > now);
  state.pluginCodes = state.pluginCodes.filter((item) => item.expiresAt > now);
  state.pluginAccessTokens = state.pluginAccessTokens.filter((item) => !item.revokedAt && item.expiresAt > now);
  state.pluginRefreshTokens = state.pluginRefreshTokens.filter((item) => item.expiresAt > now);
  state.pluginRefreshFamilies = state.pluginRefreshFamilies.filter((item) => item.expiresAt > now);
  for (const [key, limit] of Object.entries(MAX)) if (state[key].length > limit) state[key].splice(0, state[key].length - limit);
}

function revokeGrant(state, grant, now) {
  grant.revokedAt ??= now;
  for (const access of state.pluginAccessTokens) if (access.grantId === grant.id) access.revokedAt ??= now;
  const families = new Set(state.pluginRefreshFamilies.filter((family) => family.grantId === grant.id).map((family) => family.id));
  for (const family of state.pluginRefreshFamilies) if (families.has(family.id)) family.revokedAt ??= now;
  state.pluginRefreshTokens = state.pluginRefreshTokens.filter((item) => !families.has(item.familyId));
}

function removeGrant(state, grant, now) {
  // Keep the shared OAuth client: another current connection may use it.
  const ids = new Set(state.pluginGrants.filter((item) => item.accountId === grant.accountId && item.clientId === grant.clientId && (item.id === grant.id || item.revokedAt)).map((item) => item.id));
  const families = new Set(state.pluginRefreshFamilies.filter((item) => ids.has(item.grantId)).map((item) => item.id));
  for (const key of ["pluginGrants", "pluginCodes", "pluginAccessTokens", "pluginRefreshFamilies", "appApprovals"]) {
    state[key] = state[key].filter((item) => !ids.has(key === "pluginGrants" ? item.id : item.grantId));
  }
  state.pluginRefreshTokens = state.pluginRefreshTokens.filter((item) => !ids.has(item.grantId) && !families.has(item.familyId));
  state.appPolicyEvents.push({ id: randomUUID(), type: "app.connection_removed", at: new Date(now).toISOString(), accountId: grant.accountId, clientId: grant.clientId, grantId: grant.id });
  if (state.appPolicyEvents.length > 10_000) state.appPolicyEvents.splice(0, state.appPolicyEvents.length - 10_000);
}

function liveAccount(state, account, session) {
  if (!account || !session || account.id !== session.accountId || !Number.isInteger(session.sessionVersion)) return null;
  return state.accounts.find((item) => item.id === account.id && item.sessionVersion === session.sessionVersion) ?? null;
}

function authorizeInput(url, client, resource) {
  // Unknown parameters such as prompt are ignored, as OAuth requires.
  const keys = ["client_id", "redirect_uri", "response_type", "scope", "state", "code_challenge", "code_challenge_method", "resource", "ui_locales"];
  if (keys.some((key) => url.searchParams.getAll(key).length > 1)) return null;
  const callback = redirectUri(url.searchParams.get("redirect_uri"));
  const challenge = url.searchParams.get("code_challenge");
  if (!client || !callback || !redirectAllowed(client.redirectUris, callback) || url.searchParams.get("response_type") !== "code" || !scopeAllowed(url.searchParams.get("scope")) || url.searchParams.get("resource") !== resource || url.searchParams.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge ?? "")) return null;
  const stateValue = url.searchParams.get("state");
  if (stateValue !== null && (stateValue.length > 1_024 || /[\u0000-\u001f\u007f]/.test(stateValue))) return null;
  const uiLocales = url.searchParams.get("ui_locales");
  if (uiLocales !== null && (uiLocales.length > 256 || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*(?: [A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*)*$/.test(uiLocales))) return null;
  return { client, redirectUri: callback, state: stateValue, codeChallenge: challenge };
}

function destination(request) {
  const url = new URL(request.redirectUri);
  const published = request.clientHost ? ` Identity published by ${request.clientHost}.` : "";
  return url.protocol === "http:"
    ? `This app runs on your own computer. Continue only if you just started this connection yourself.${published}`
    : `You will return to ${url.host}.${published}`;
}

function consentPage(account, csrf, requestValue, request, connections, strongAuth) {
  const rows = connections.map((item) => {
    const nickname = readNickname(item.nickname);
    const name = nickname ? `${nickname} (${item.serverIp || "IP unavailable"})` : item.serverIp || "IP unavailable";
    return `<li><strong>${escape(name)}</strong><br><small>${escape(item.region || "Region unavailable")} · ${escape(item.remoteUser?.username || "Local account unavailable")}</small></li>`;
  }).join("");
  const servers = connections.length
    ? `<details class="consent-servers"><summary>Access to ${connections.length} ${connections.length === 1 ? "server" : "servers"}, and servers you connect later</summary><ul>${rows}</ul></details>`
    : "<p>No servers are connected yet. Servers you connect later will be available.</p>";
  // Confirming happens here: the passkey button reloads this page with Allow turned on.
  const here = `/plugin/oauth/authorize?request=${requestValue}`;
  const passkeys = Boolean(account.passkeys?.length), mfa = Boolean(account.mfa?.encryptedSecret);
  const confirm = strongAuth ? "" : passkeys || mfa
    ? `<div class="consent-confirm"><p><strong>Confirm it’s you to allow this.</strong> Panelavo checks again before it connects an app.</p>${passkeys ? `<div data-passkey="confirm" data-csrf="${escape(csrf)}" data-next="${escape(here)}"><button class="button" type="button" disabled>Confirm with a passkey</button><p class="passkey-message" role="alert" hidden></p><p class="form-note" data-passkey-unsupported>This browser cannot use passkeys.</p></div>` : ""}<p><a href="/confirm?next=${encodeURIComponent(here)}">${passkeys ? "Use your password and a code instead" : "Confirm with your authenticator app"}</a></p></div>`
    : `<div class="consent-confirm"><p><strong>Protect your account first.</strong> Add a passkey or an authenticator app, then you return here.</p><p><a class="button" href="/account?next=${encodeURIComponent(here)}">Add a passkey or authenticator app</a></p></div>`;
  return renderHandoff(`Connect ${request.clientName}`, `<h1>Connect ${escape(request.clientName)} to Panelavo?</h1><p>Signed in as <strong>${escape(account.username)}</strong>. <small>${escape(destination(request))}</small></p>${servers}<ul class="consent-permissions"><li><strong>Website tools</strong> with each server account’s live permissions.</li><li><strong>Panel administration</strong> only where that account is a Super Admin, within your <a href="/permissions">access policy</a>.</li><li><strong>Account SSH</strong> only after you approve it for a server.</li></ul><p class="form-note">Unknown, sensitive and write actions ask before they run. Passwords, MFA secrets, browser sessions and stored SSH keys are never shared. The connection lasts up to 30 days; disconnect it any time on the <a href="/chatgpt">AI assistants page</a>.</p>${confirm}<form method="post" action="/plugin/oauth/authorize"><input type="hidden" name="request" value="${escape(requestValue)}"><input type="hidden" name="csrf" value="${escape(csrf)}"><button class="button" name="decision" value="approve"${strongAuth ? "" : " disabled"}>Allow</button><button class="button button-secondary" name="decision" value="deny">Cancel</button></form>`, { script: !strongAuth });
}

export function safePluginReturnPath(value, origin) {
  if (typeof value !== "string" || value.length > 200) return null;
  try {
    const url = new URL(value, origin);
    return url.origin === origin && url.pathname === "/plugin/oauth/authorize" && !url.hash && [...url.searchParams.keys()].every((key) => key === "request") && url.searchParams.getAll("request").length === 1 && OPAQUE.test(url.searchParams.get("request") ?? "") ? `${url.pathname}${url.search}` : null;
  } catch { return null; }
}

export function createAccountPluginOAuth({ store, origin, secret, requireStrongAuth = () => true, readClientDocument }) {
  if (canonicalOrigin(origin) !== origin || typeof secret !== "string" || secret.length < 32) throw new Error("Plugin OAuth requires an exact HTTPS origin and strong secret");
  const resource = `${origin}/mcp`;
  const metadataClient = createClientMetadata({ redirectUri, ...(readClientDocument ? { read: readClientDocument } : {}) });
  const rates = new Map();
  const permit = (req, bucket, limit) => {
    // Behind the loopback proxy every socket address is 127.0.0.1, so take
    // the address Nginx sets; otherwise one caller fills everyone's bucket.
    const peer = req.socket?.remoteAddress || "unknown";
    const forwarded = typeof req.headers?.["x-real-ip"] === "string" ? req.headers["x-real-ip"].trim() : "";
    const loopback = peer === "::1" || peer.startsWith("127.") || peer === "::ffff:127.0.0.1";
    const address = loopback && isIP(forwarded) ? forwarded : peer;
    const now = Date.now(), key = `${bucket}:${address}`, old = rates.get(key);
    const item = !old || old.reset <= now ? { count: 0, reset: now + 60_000 } : old;
    item.count += 1; rates.set(key, item);
    if (rates.size > 2_000) rates.delete(rates.keys().next().value);
    return item.count <= limit;
  };
  const metadata = { issuer: origin, authorization_endpoint: `${origin}/plugin/oauth/authorize`, token_endpoint: `${origin}/plugin/oauth/token`, registration_endpoint: `${origin}/plugin/oauth/register`, revocation_endpoint: `${origin}/plugin/oauth/revoke`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"], scopes_supported: [SCOPE], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true };
  const protectedMetadata = { resource, authorization_servers: [origin], scopes_supported: [SCOPE], bearer_methods_supported: ["header"] };

  const issue = (state, grant, familyId, now) => {
    const accessValue = token("pacc"), refreshValue = token("pref");
    const access = { id: randomUUID(), tokenHash: hash(secret, "access", accessValue), grantId: grant.id, clientId: grant.clientId, accountId: grant.accountId, sessionVersion: grant.sessionVersion, resource, createdAt: now, expiresAt: now + ACCESS_AGE };
    const refresh = { id: randomUUID(), tokenHash: hash(secret, "refresh", refreshValue), familyId, grantId: grant.id, clientId: grant.clientId, accountId: grant.accountId, sessionVersion: grant.sessionVersion, resource, createdAt: now, expiresAt: grant.expiresAt };
    state.pluginAccessTokens.push(access); state.pluginRefreshTokens.push(refresh);
    return { access_token: accessValue, token_type: "Bearer", expires_in: ACCESS_AGE / 1000, refresh_token: refreshValue, scope: SCOPE };
  };

  return {
    async handle(req, res, url, context = {}) {
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") { json(res, 200, metadata); return true; }
      if (req.method === "GET" && ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"].includes(url.pathname)) { json(res, 200, protectedMetadata); return true; }
      if (url.pathname === "/plugin/oauth/register") {
        if (req.method !== "POST") { oauthError(res, 405, "invalid_request"); return true; }
        if (!permit(req, "register", 20)) { oauthError(res, 429, "slow_down"); return true; }
        let body; try { body = await read(req, "json"); } catch (error) { oauthError(res, error.status ?? 400, "invalid_client_metadata"); return true; }
        const redirects = Array.isArray(body.redirect_uris) ? [...new Set(body.redirect_uris.map(redirectUri))] : [];
        if (!redirects.length || redirects.some((item) => !item) || redirects.length > 10 || (body.token_endpoint_auth_method ?? "none") !== "none" || !scopeAllowed(body.scope)) { oauthError(res, 400, "invalid_client_metadata"); return true; }
        const now = Date.now(), record = { id: `pclient_${randomUUID()}`, clientName: typeof body.client_name === "string" ? body.client_name.trim().slice(0, 100) || "Connected app" : "Connected app", redirectUris: redirects, createdAt: now };
        await store.mutate((state) => { prune(state, now); state.pluginClients.push(record); prune(state, now); });
        json(res, 201, { client_id: record.id, client_id_issued_at: Math.floor(now / 1000), client_name: record.clientName, redirect_uris: record.redirectUris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE }); return true;
      }
      if (url.pathname === "/plugin/oauth/authorize" && req.method === "GET") {
        const opaque = url.searchParams.get("request");
        if (!opaque) {
          const wanted = url.searchParams.get("client_id");
          const described = isMetadataClientId(wanted);
          if (described && !permit(req, "client-metadata", 30)) { oauthError(res, 429, "slow_down"); return true; }
          const client = described ? await metadataClient(wanted) : store.snapshot().pluginClients.find((item) => item.id === wanted);
          if (described && !client) { oauthError(res, 400, "invalid_client", "This app's identity document could not be verified."); return true; }
          const input = authorizeInput(url, client, resource);
          if (!input) { oauthError(res, 400, "invalid_request"); return true; }
          const requestValue = token("preq"), now = Date.now();
          await store.mutate((state) => { prune(state, now); state.pluginRequests.push({ requestHash: hash(secret, "request", requestValue), clientId: input.client.id, clientName: input.client.clientName, ...(input.client.host ? { clientHost: input.client.host } : {}), redirectUri: input.redirectUri, state: input.state, codeChallenge: input.codeChallenge, resource, createdAt: now, expiresAt: now + REQUEST_AGE }); prune(state, now); });
          redirect(res, `/login?next=${encodeURIComponent(`/plugin/oauth/authorize?request=${requestValue}`)}`); return true;
        }
        if (!safePluginReturnPath(`${url.pathname}${url.search}`, origin)) { oauthError(res, 400, "invalid_request"); return true; }
        const snapshot = store.snapshot(), current = liveAccount(snapshot, context.account, context.session), request = snapshot.pluginRequests.find((item) => equal(item.requestHash, hash(secret, "request", opaque)) && item.expiresAt > Date.now());
        if (!current) { redirect(res, `/login?next=${encodeURIComponent(`/plugin/oauth/authorize?request=${opaque}`)}`); return true; }
        if (!request) { oauthError(res, 400, "invalid_request", "The authorization request expired."); return true; }
        const callbackOrigin = cspFormActionOrigin(request.redirectUri);
        if (!callbackOrigin) { oauthError(res, 400, "invalid_request", "The registered callback is invalid."); return true; }
        const connections = snapshot.connections.filter((item) => item.accountId === current.id && item.status === "active");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": `default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`,
        }); res.end(consentPage(current, context.csrf, opaque, request, connections, requireStrongAuth({ account: current, session: context.session }))); return true;
      }
      if (url.pathname === "/plugin/oauth/authorize" && req.method === "POST") {
        if (req.headers.origin !== origin) { oauthError(res, 403, "access_denied"); return true; }
        let form; try { form = await read(req, "form", new Set(["request", "csrf", "decision"])); } catch (error) { oauthError(res, error.status ?? 400, "invalid_request"); return true; }
        if (!OPAQUE.test(form.request ?? "") || !equal(form.csrf, context.csrf) || !["approve", "deny"].includes(form.decision)) { oauthError(res, 403, "access_denied"); return true; }
        const now = Date.now(), outcome = await store.mutate((state) => {
          const current = liveAccount(state, context.account, context.session), index = state.pluginRequests.findIndex((item) => equal(item.requestHash, hash(secret, "request", form.request)));
          if (!current || index < 0) return null;
          const request = state.pluginRequests.splice(index, 1)[0];
          if (request.expiresAt <= now) return null;
          if (form.decision === "deny") return { request, denied: true };
          if (!requireStrongAuth({ account: current, session: context.session })) return { request, strongAuthRequired: true };
          const grant = { id: randomUUID(), clientId: request.clientId, clientName: request.clientName, accountId: current.id, sessionVersion: current.sessionVersion, resource, capabilityRevision: 2, canAdminister: true, canUseAccountSsh: true, strongAuthAt: now, createdAt: now, expiresAt: now + GRANT_AGE };
          // Every copy of a described app shares one client_id. Keep one grant per
          // computer, and drop the oldest unused ones left by reconnecting.
          if (isMetadataClientId(grant.clientId)) {
            const active = state.pluginGrants.filter((item) => item.accountId === grant.accountId && item.clientId === grant.clientId && !item.revokedAt && item.expiresAt > now).sort((left, right) => (left.lastUsedAt ?? left.createdAt) - (right.lastUsedAt ?? right.createdAt));
            while (active.length >= MAX_SHARED_GRANTS) removeGrant(state, active.shift(), now);
          }
          const codeValue = token("pcode"); state.pluginGrants.push(grant); state.pluginCodes.push({ codeHash: hash(secret, "code", codeValue), grantId: grant.id, clientId: grant.clientId, accountId: grant.accountId, sessionVersion: grant.sessionVersion, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge, resource, createdAt: now, expiresAt: now + CODE_AGE }); prune(state, now);
          return { request, codeValue };
        });
        if (!outcome) { oauthError(res, 400, "invalid_request"); return true; }
        if (outcome.strongAuthRequired) { oauthError(res, 403, "access_denied", "Confirm your identity with a passkey or authenticator app before granting administration or Account SSH access."); return true; }
        const callback = new URL(outcome.request.redirectUri); callback.searchParams.set(outcome.denied ? "error" : "code", outcome.denied ? "access_denied" : outcome.codeValue); if (outcome.request.state !== null) callback.searchParams.set("state", outcome.request.state); callback.searchParams.set("iss", origin); redirect(res, callback.toString()); return true;
      }
      if (url.pathname === "/plugin/oauth/token") {
        if (req.method !== "POST") { oauthError(res, 405, "invalid_request"); return true; }
        if (!permit(req, "token", 60)) { oauthError(res, 429, "slow_down"); return true; }
        let form; try { form = await read(req, "form", new Set(["grant_type", "code", "redirect_uri", "client_id", "code_verifier", "refresh_token", "resource"])); } catch (error) { oauthError(res, error.status ?? 400, "invalid_request"); return true; }
        const now = Date.now();
        if (form.grant_type === "authorization_code") {
          if (!VERIFIER.test(form.code_verifier ?? "") || form.resource !== resource) { oauthError(res, 400, "invalid_grant"); return true; }
          const result = await store.mutate((state) => {
            const index = state.pluginCodes.findIndex((item) => equal(item.codeHash, hash(secret, "code", form.code))); if (index < 0) return null;
            const code = state.pluginCodes.splice(index, 1)[0], grant = state.pluginGrants.find((item) => item.id === code.grantId && !item.revokedAt), account = state.accounts.find((item) => item.id === code.accountId && item.sessionVersion === code.sessionVersion);
            const challenge = createHash("sha256").update(form.code_verifier).digest("base64url");
            if (!grant || grant.expiresAt <= now || !account || code.expiresAt <= now || code.clientId !== form.client_id || code.redirectUri !== redirectUri(form.redirect_uri) || code.resource !== resource || challenge !== code.codeChallenge) return null;
            const family = { id: randomUUID(), grantId: grant.id, clientId: grant.clientId, resource, usedHashes: [], createdAt: now, expiresAt: grant.expiresAt }; state.pluginRefreshFamilies.push(family); return issue(state, grant, family.id, now);
          });
          if (!result) oauthError(res, 400, "invalid_grant"); else json(res, 200, result); return true;
        }
        if (form.grant_type === "refresh_token") {
          if (form.resource !== resource) { oauthError(res, 400, "invalid_grant"); return true; }
          const result = await store.mutate((state) => {
            const wanted = hash(secret, "refresh", form.refresh_token), index = state.pluginRefreshTokens.findIndex((item) => equal(item.tokenHash, wanted));
            if (index < 0) {
              const family = state.pluginRefreshFamilies.find((item) => item.clientId === form.client_id && item.resource === resource && item.usedHashes?.some((used) => equal(used, wanted)));
              const grant = family && state.pluginGrants.find((item) => item.id === family.grantId); if (grant) revokeGrant(state, grant, now);
              return { replay: Boolean(grant) };
            }
            const refresh = state.pluginRefreshTokens[index], family = state.pluginRefreshFamilies.find((item) => item.id === refresh.familyId && !item.revokedAt), grant = state.pluginGrants.find((item) => item.id === refresh.grantId && !item.revokedAt), account = grant && state.accounts.find((item) => item.id === grant.accountId && item.sessionVersion === grant.sessionVersion);
            if (!family || !grant || !account || refresh.expiresAt <= now || grant.expiresAt <= now || refresh.clientId !== form.client_id || refresh.resource !== resource) return null;
            state.pluginRefreshTokens.splice(index, 1); family.usedHashes ??= []; family.usedHashes.push(wanted); if (family.usedHashes.length > 400) family.usedHashes.splice(0, family.usedHashes.length - 400); return { response: issue(state, grant, family.id, now) };
          });
          if (!result?.response) oauthError(res, 400, "invalid_grant", result?.replay ? "Refresh token replay revoked this connection." : undefined); else json(res, 200, result.response); return true;
        }
        oauthError(res, 400, "unsupported_grant_type"); return true;
      }
      if (url.pathname === "/plugin/oauth/revoke") {
        if (req.method !== "POST") { oauthError(res, 405, "invalid_request"); return true; }
        let form; try { form = await read(req, "form", new Set(["token", "token_type_hint", "client_id"])); } catch (error) { oauthError(res, error.status ?? 400, "invalid_request"); return true; }
        await store.mutate((state) => { const access = state.pluginAccessTokens.find((item) => item.clientId === form.client_id && equal(item.tokenHash, hash(secret, "access", form.token))); const refresh = state.pluginRefreshTokens.find((item) => item.clientId === form.client_id && equal(item.tokenHash, hash(secret, "refresh", form.token))); const grant = state.pluginGrants.find((item) => item.id === (access?.grantId ?? refresh?.grantId)); if (grant) revokeGrant(state, grant, Date.now()); });
        res.writeHead(200, { "cache-control": "no-store" }); res.end(); return true;
      }
      if (url.pathname === "/plugin/oauth/disconnect") {
        if (req.method !== "POST") { oauthError(res, 405, "invalid_request"); return true; }
        if (req.headers.origin !== origin) { oauthError(res, 403, "access_denied"); return true; }
        let form; try { form = await read(req, "form", new Set(["grantId", "csrf"])); } catch (error) { oauthError(res, error.status ?? 400, "invalid_request"); return true; }
        if (!UUID.test(form.grantId ?? "") || !equal(form.csrf, context.csrf)) { oauthError(res, 403, "access_denied"); return true; }
        const changed = await store.mutate((state) => { const account = liveAccount(state, context.account, context.session), grant = account && state.pluginGrants.find((item) => item.id === form.grantId && item.accountId === account.id); if (!grant) return false; removeGrant(state, grant, Date.now()); return true; });
        if (!changed) oauthError(res, 404, "invalid_request"); else redirect(res, "/chatgpt?disconnected=1"); return true;
      }
      return false;
    },
    async verify(req) {
      const match = req.headers.authorization?.match(/^Bearer (pacc_[A-Za-z0-9_-]{43})$/); if (!match) throw Object.assign(new Error("invalid_token"), { status: 401 });
      const now = Date.now(), wanted = hash(secret, "access", match[1]);
      const result = await store.mutate((state) => { const access = state.pluginAccessTokens.find((item) => equal(item.tokenHash, wanted)), grant = access && state.pluginGrants.find((item) => item.id === access.grantId), account = grant && state.accounts.find((item) => item.id === grant.accountId && item.sessionVersion === grant.sessionVersion); if (!access || access.revokedAt || access.expiresAt <= now || !grant || grant.revokedAt || grant.expiresAt <= now || !account || access.resource !== resource) return null; access.lastUsedAt = now; grant.lastUsedAt = now; return { accountId: grant.accountId, clientId: grant.clientId, grantId: grant.id, credentialId: access.id, sessionVersion: grant.sessionVersion, expiresAt: access.expiresAt, grantRevision: Number.isInteger(grant.capabilityRevision) ? grant.capabilityRevision : 1, canAdminister: grant.canAdminister === true, canUseAccountSsh: grant.canUseAccountSsh === true }; });
      if (!result) throw Object.assign(new Error("invalid_token"), { status: 401 }); return result;
    },
  };
}
