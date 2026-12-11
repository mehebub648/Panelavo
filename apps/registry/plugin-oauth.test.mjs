import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { RegistryStore } from "./store.mjs";
import { createAccountPluginOAuth, safePluginReturnPath } from "./plugin-oauth.mjs";

const ORIGIN = "https://panelavo.cloud";
const RESOURCE = `${ORIGIN}/mcp`;
const CALLBACK = "https://chatgpt.example/oauth/callback";
const ACCOUNT = "123e4567-e89b-42d3-a456-426614174000";
const OTHER = "223e4567-e89b-42d3-a456-426614174000";
const GRANT = "323e4567-e89b-42d3-a456-426614174000";
const VERIFIER = "v".repeat(43);

function response() {
  return { status: null, headers: {}, body: "", writeHead(status, headers = {}) { this.status = status; this.headers = headers; }, end(value = "") { this.body += value ? String(value) : ""; } };
}

function request(method, values, type = "form", headers = {}) {
  const raw = values === undefined ? "" : type === "json" ? JSON.stringify(values) : new URLSearchParams(values).toString();
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method;
  req.headers = { ...(raw ? { "content-type": type === "json" ? "application/json" : "application/x-www-form-urlencoded" } : {}), ...headers };
  req.socket = { remoteAddress: "203.0.113.8" };
  return req;
}

async function call(provider, method, path, values, type, context = {}, headers = {}) {
  const res = response();
  await provider.handle(request(method, values, type, headers), res, new URL(path, ORIGIN), context);
  return res;
}

async function fixture(options = {}) {
  const store = new RegistryStore(join(await mkdtemp(join(tmpdir(), "plugin-oauth-")), "registry.json"));
  await store.load();
  const account = { id: ACCOUNT, username: "alice", displayName: "Alice", passwordHash: "secret", role: "member", sessionVersion: 2, createdAt: new Date().toISOString() };
  const other = { ...account, id: OTHER, username: "other", sessionVersion: 0 };
  await store.mutate((state) => {
    state.accounts.push(account, other);
    state.connections.push(
      { id: "423e4567-e89b-42d3-a456-426614174000", accountId: ACCOUNT, status: "active", serverIp: "91.108.104.57", region: "Mumbai", label: "Main", remoteUser: { username: "local-alice" } },
      { id: "523e4567-e89b-42d3-a456-426614174000", accountId: OTHER, status: "active", serverIp: "203.0.113.9", region: "Other", remoteUser: { username: "other-local" } },
    );
  });
  const provider = createAccountPluginOAuth({ store, origin: ORIGIN, secret: "s".repeat(64), ...options });
  const registered = await call(provider, "POST", "/plugin/oauth/register", { client_name: "ChatGPT", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", scope: "panelavo:access" }, "json");
  const clientId = JSON.parse(registered.body).client_id;
  const context = { account: { id: ACCOUNT, username: "alice" }, session: { accountId: ACCOUNT, sessionVersion: 2, exp: Math.floor(Date.now() / 1000) + 3600 }, csrf: "csrf-token" };
  return { store, provider, clientId, context };
}

async function authorize(fx, overrides = {}) {
  const url = new URL("/plugin/oauth/authorize", ORIGIN);
  for (const [key, value] of Object.entries({ client_id: fx.clientId, redirect_uri: CALLBACK, response_type: "code", scope: "panelavo:access", state: "opaque-client-state", code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"), code_challenge_method: "S256", resource: RESOURCE, ...overrides })) url.searchParams.set(key, value);
  const start = await call(fx.provider, "GET", url.toString());
  const next = new URL(start.headers.location, ORIGIN).searchParams.get("next");
  const opaque = new URL(next, ORIGIN).searchParams.get("request");
  return { start, next, opaque, url };
}

async function approve(fx, opaque) {
  const res = await call(fx.provider, "POST", "/plugin/oauth/authorize", { request: opaque, csrf: "csrf-token", decision: "approve" }, "form", fx.context, { origin: ORIGIN });
  return new URL(res.headers.location).searchParams.get("code");
}

async function exchange(fx, code) {
  return call(fx.provider, "POST", "/plugin/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: fx.clientId, code_verifier: VERIFIER, resource: RESOURCE }, "form");
}

test("plugin discovery, DCR, safe login return, and consent expose only owned server metadata", async () => {
  const fx = await fixture();
  const metadata = await call(fx.provider, "GET", "/.well-known/oauth-authorization-server");
  assert.equal(JSON.parse(metadata.body).issuer, ORIGIN);
  const { start, next, opaque } = await authorize(fx);
  assert.equal(start.status, 303);
  assert.equal(safePluginReturnPath(next, ORIGIN), next);
  assert.equal(safePluginReturnPath("https://evil.example/plugin/oauth/authorize?request=" + opaque, ORIGIN), null);
  const consent = await call(fx.provider, "GET", next, undefined, undefined, fx.context);
  assert.match(consent.body, /91\.108\.104\.57 \(Main\)/);
  assert.match(consent.body, /Mumbai · local-alice/);
  assert.doesNotMatch(consent.body, /203\.0\.113\.9|passwordHash|sessionVersion/);
  assert.match(consent.body, /Servers connected to this account later will also be available/);
  assert.match(consent.body, /Account and panel administration/);
  assert.match(consent.body, /Account SSH.*blocked until/i);
  assert.match(consent.body, /Passwords, MFA secrets and native browser sessions are never shared/);
});

test("ChatGPT ui_locales completes consent without weakening OAuth bindings", async () => {
  const fx = await fixture();
  const { next, opaque, url } = await authorize(fx, { ui_locales: "en-US" });
  assert.equal("uiLocales" in fx.store.snapshot().pluginRequests[0], false);
  const duplicate = new URL(url);
  duplicate.searchParams.append("ui_locales", "fr");
  assert.equal((await call(fx.provider, "GET", duplicate.toString())).status, 400);
  const oversized = new URL(url);
  oversized.searchParams.set("ui_locales", "e".repeat(257));
  assert.equal((await call(fx.provider, "GET", oversized.toString())).status, 400);
  const consent = await call(fx.provider, "GET", next, undefined, undefined, fx.context);
  assert.equal(consent.status, 200);
  assert.match(consent.body, /Connect ChatGPT to Panelavo/);
  const code = await approve(fx, opaque);
  const issued = await exchange(fx, code);
  assert.equal(issued.status, 200);
  const tokens = JSON.parse(issued.body);
  const bearer = request("GET");
  bearer.headers.authorization = `Bearer ${tokens.access_token}`;
  const verified = await fx.provider.verify(bearer);
  assert.equal(verified.accountId, ACCOUNT);
  assert.equal(verified.clientId, fx.clientId);
  assert.equal(fx.store.snapshot().pluginGrants[0].resource, RESOURCE);
  assert.equal(fx.store.snapshot().pluginGrants[0].capabilityRevision, 2);
  assert.equal(fx.store.snapshot().pluginGrants[0].canAdminister, true);
  assert.equal(fx.store.snapshot().pluginGrants[0].canUseAccountSsh, true);
});

test("privileged plugin consent requires a freshly verified second factor", async () => {
  const fx = await fixture({ requireStrongAuth: () => false });
  const { next, opaque } = await authorize(fx);
  const consent = await call(fx.provider, "GET", next, undefined, undefined, fx.context);
  assert.match(consent.body, /Enable MFA and confirm your password/);
  assert.match(consent.body, /value="approve" disabled>Allow these permissions/);
  const denied = await call(fx.provider, "POST", "/plugin/oauth/authorize", { request: opaque, csrf: "csrf-token", decision: "approve" }, "form", fx.context, { origin: ORIGIN });
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).error, "access_denied");
  assert.equal(fx.store.snapshot().pluginGrants.length, 0);
});

test("consent is CSRF protected, account isolated, one-use, and PKCE/resource bound", async () => {
  const fx = await fixture();
  const { opaque } = await authorize(fx);
  let denied = await call(fx.provider, "POST", "/plugin/oauth/authorize", { request: opaque, csrf: "wrong", decision: "approve" }, "form", fx.context, { origin: ORIGIN });
  assert.equal(denied.status, 403);
  const code = await approve(fx, opaque);
  assert.ok(code.startsWith("pcode_"));
  const wrong = await call(fx.provider, "POST", "/plugin/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: fx.clientId, code_verifier: VERIFIER, resource: `${ORIGIN}/other` }, "form");
  assert.equal(wrong.status, 400);
  const exchanged = await exchange(fx, code);
  assert.equal(exchanged.status, 200);
  const reused = await exchange(fx, code);
  assert.equal(reused.status, 400);
});

test("access verification rechecks session version and refresh replay revokes the exact family", async () => {
  const fx = await fixture(), { opaque } = await authorize(fx), code = await approve(fx, opaque), issued = JSON.parse((await exchange(fx, code)).body);
  const bearer = request("GET"); bearer.headers.authorization = `Bearer ${issued.access_token}`;
  const verified = await fx.provider.verify(bearer);
  assert.deepEqual(Object.keys(verified).sort(), ["accountId", "canAdminister", "canUseAccountSsh", "clientId", "credentialId", "expiresAt", "grantId", "grantRevision", "sessionVersion"]);
  const refreshed = await call(fx.provider, "POST", "/plugin/oauth/token", { grant_type: "refresh_token", refresh_token: issued.refresh_token, client_id: fx.clientId, resource: RESOURCE }, "form");
  assert.equal(refreshed.status, 200);
  const replay = await call(fx.provider, "POST", "/plugin/oauth/token", { grant_type: "refresh_token", refresh_token: issued.refresh_token, client_id: fx.clientId, resource: RESOURCE }, "form");
  assert.equal(replay.status, 400);
  const nextBearer = request("GET"); nextBearer.headers.authorization = `Bearer ${JSON.parse(refreshed.body).access_token}`;
  await assert.rejects(() => fx.provider.verify(nextBearer), /invalid_token/);
  const state = fx.store.snapshot();
  assert.equal(state.pluginAccessTokens.every((item) => !item.tokenHash.includes("pacc_")), true);
  assert.equal(state.pluginRefreshTokens.every((item) => !item.tokenHash.includes("pref_")), true);
});

test("browser disconnect requires live ownership and revokes the whole grant", async () => {
  const fx = await fixture(), { opaque } = await authorize(fx), code = await approve(fx, opaque), issued = JSON.parse((await exchange(fx, code)).body);
  const grantId = fx.store.snapshot().pluginGrants[0].id;
  let res = await call(fx.provider, "POST", "/plugin/oauth/disconnect", { grantId, csrf: "csrf-token" }, "form", { account: { id: OTHER }, session: { accountId: OTHER, sessionVersion: 0 }, csrf: "csrf-token" }, { origin: ORIGIN });
  assert.equal(res.status, 404);
  res = await call(fx.provider, "POST", "/plugin/oauth/disconnect", { grantId, csrf: "csrf-token" }, "form", fx.context, { origin: ORIGIN });
  assert.equal(res.status, 303);
  const bearer = request("GET"); bearer.headers.authorization = `Bearer ${issued.access_token}`;
  await assert.rejects(() => fx.provider.verify(bearer), /invalid_token/);
});

test("disconnect removes obsolete credentials and approvals while preserving the current shared-client connection", async () => {
  const fx = await fixture();
  const first = await authorize(fx), oldCode = await approve(fx, first.opaque), oldTokens = JSON.parse((await exchange(fx, oldCode)).body);
  const oldGrant = fx.store.snapshot().pluginGrants[0];
  const second = await authorize(fx), currentCode = await approve(fx, second.opaque), currentTokens = JSON.parse((await exchange(fx, currentCode)).body);
  const currentGrant = fx.store.snapshot().pluginGrants.find((item) => item.id !== oldGrant.id);
  const revokedId = "623e4567-e89b-42d3-a456-426614174000";
  const otherId = "723e4567-e89b-42d3-a456-426614174000";
  await fx.store.mutate((state) => {
    state.pluginGrants.push({ ...oldGrant, id: revokedId, revokedAt: Date.now() }, { ...oldGrant, id: otherId, accountId: OTHER, revokedAt: Date.now() });
    state.appApprovals.push({ id: "old-approval", grantId: oldGrant.id, encryptedArgs: "old encrypted arguments" }, { id: "current-approval", grantId: currentGrant.id });
    state.pluginCodes.push({ grantId: oldGrant.id, codeHash: "old-code", expiresAt: Date.now() + 60_000 });
  });
  const connections = fx.store.snapshot().connections;
  const res = await call(fx.provider, "POST", "/plugin/oauth/disconnect", { grantId: oldGrant.id, csrf: "csrf-token" }, "form", fx.context, { origin: ORIGIN });
  assert.equal(res.status, 303);
  const state = fx.store.snapshot();
  for (const key of ["pluginGrants", "pluginCodes", "pluginAccessTokens", "pluginRefreshTokens", "pluginRefreshFamilies", "appApprovals"]) {
    assert.ok(state[key].every((item) => ![oldGrant.id, revokedId].includes(key === "pluginGrants" ? item.id : item.grantId)), key);
  }
  assert.ok(state.pluginGrants.some((item) => item.id === otherId), "another account's history is retained");
  assert.ok(state.pluginGrants.some((item) => item.id === currentGrant.id));
  assert.ok(state.pluginClients.some((item) => item.id === fx.clientId), "shared client registration is retained");
  assert.deepEqual(state.connections, connections);
  assert.deepEqual(state.appApprovals.map((item) => item.id), ["current-approval"]);
  const oldBearer = request("GET"); oldBearer.headers.authorization = `Bearer ${oldTokens.access_token}`;
  await assert.rejects(() => fx.provider.verify(oldBearer), /invalid_token/);
  const oldRefresh = await call(fx.provider, "POST", "/plugin/oauth/token", { grant_type: "refresh_token", refresh_token: oldTokens.refresh_token, client_id: fx.clientId, resource: RESOURCE }, "form");
  assert.equal(oldRefresh.status, 400);
  const currentBearer = request("GET"); currentBearer.headers.authorization = `Bearer ${currentTokens.access_token}`;
  assert.equal((await fx.provider.verify(currentBearer)).grantId, currentGrant.id);
  assert.ok(state.appPolicyEvents.some((item) => item.type === "app.connection_removed" && item.grantId === oldGrant.id));
});

test("expired access and account session changes fail closed", async () => {
  const fx = await fixture(), { opaque } = await authorize(fx), code = await approve(fx, opaque), issued = JSON.parse((await exchange(fx, code)).body);
  await fx.store.mutate((state) => { state.pluginAccessTokens[0].expiresAt = Date.now() - 1; });
  let bearer = request("GET"); bearer.headers.authorization = `Bearer ${issued.access_token}`;
  await assert.rejects(() => fx.provider.verify(bearer), /invalid_token/);

  const changed = await fixture(), started = await authorize(changed), changedCode = await approve(changed, started.opaque), changedIssued = JSON.parse((await exchange(changed, changedCode)).body);
  await changed.store.mutate((state) => { state.accounts.find((item) => item.id === ACCOUNT).sessionVersion += 1; });
  bearer = request("GET"); bearer.headers.authorization = `Bearer ${changedIssued.access_token}`;
  await assert.rejects(() => changed.provider.verify(bearer), /invalid_token/);
});

test("grant lifetime is thirty days and an expired grant cannot exchange a code", async () => {
  const fx = await fixture(), { opaque } = await authorize(fx), code = await approve(fx, opaque);
  const grant = fx.store.snapshot().pluginGrants[0];
  assert.ok(grant.expiresAt - grant.createdAt >= 30 * 86_400_000 - 10);
  assert.ok(grant.expiresAt > fx.context.session.exp * 1000);
  await fx.store.mutate((state) => { state.pluginGrants[0].expiresAt = Date.now() - 1; });
  const denied = await exchange(fx, code);
  assert.equal(denied.status, 400);
  assert.equal(JSON.parse(denied.body).error, "invalid_grant");
});

test("refreshing a legacy grant never adds administration or account SSH consent", async () => {
  const fx = await fixture(), { opaque } = await authorize(fx), code = await approve(fx, opaque), issued = JSON.parse((await exchange(fx, code)).body);
  await fx.store.mutate((state) => {
    delete state.pluginGrants[0].capabilityRevision;
    delete state.pluginGrants[0].canAdminister;
    delete state.pluginGrants[0].canUseAccountSsh;
  });
  const refreshed = JSON.parse((await call(fx.provider, "POST", "/plugin/oauth/token", { grant_type: "refresh_token", refresh_token: issued.refresh_token, client_id: fx.clientId, resource: RESOURCE }, "form")).body);
  const bearer = request("GET"); bearer.headers.authorization = `Bearer ${refreshed.access_token}`;
  const verified = await fx.provider.verify(bearer);
  assert.equal(verified.grantRevision, 1);
  assert.equal(verified.canAdminister, false);
  assert.equal(verified.canUseAccountSsh, false);
  assert.equal(fx.store.snapshot().pluginGrants[0].capabilityRevision, undefined);
});
