import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { RegistryStore } from "./store.mjs";
import { createSsoProvider, safeSsoReturnPath, validateAuthorizationRequest } from "./sso.mjs";

const ISSUER = "https://panelavo.cloud";
const CLIENT = "https://panel.example";
const REDIRECT = `${CLIENT}/api/auth/panelavo/callback`;
const ACCOUNT_ID = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_ACCOUNT_ID = "223e4567-e89b-42d3-a456-426614174000";
const INSTALLATION_ID = "323e4567-e89b-42d3-a456-426614174000";
const CONNECTION_ID = "423e4567-e89b-42d3-a456-426614174000";
const SECOND_CONNECTION_ID = "523e4567-e89b-42d3-a456-426614174000";
const VERIFIER = "v".repeat(43);
const SERVER_LIST_SCOPE = "openid panelavo:servers:read";
const SERVER_LABEL_SCOPE = "openid panelavo:servers:read panelavo:servers:labels";

function response() {
  return {
    status: null, headers: {}, body: "",
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; return this; },
    end(value = "") { this.body += value ? String(value) : ""; return this; },
  };
}

function request(method, values = null, contentType = "application/x-www-form-urlencoded") {
  const encoded = values ? new URLSearchParams(values).toString() : "";
  const req = Readable.from(encoded ? [Buffer.from(encoded)] : []);
  req.method = method;
  req.headers = values ? { "content-type": contentType } : {};
  return req;
}

function authorizationUrl(overrides = {}) {
  const values = {
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "openid",
    state: "state-value-123",
    nonce: "nonce-value-123",
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    panelavo_user_id: "local-user-one",
    panelavo_installation_id: INSTALLATION_ID,
    panelavo_connection_id: CONNECTION_ID,
    ...overrides,
  };
  const url = new URL(`${ISSUER}/sso/authorize`);
  for (const [key, value] of Object.entries(values)) if (value !== null) url.searchParams.set(key, value);
  return url;
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-sso-"));
  const dataPath = join(directory, "registry.json");
  const keyPath = join(directory, "panelavo-sso-signing.json");
  const store = new RegistryStore(dataPath);
  await store.load();
  const account = { id: ACCOUNT_ID, username: "alice.cloud", displayName: "Alice", passwordHash: "hidden", role: "member", sessionVersion: 2, createdAt: new Date(0).toISOString() };
  const otherAccount = { id: OTHER_ACCOUNT_ID, username: "owner", displayName: "Owner", passwordHash: "hidden", role: "owner", sessionVersion: 0, createdAt: new Date(0).toISOString() };
  const connection = { id: CONNECTION_ID, accountId: ACCOUNT_ID, origin: CLIENT, installationId: INSTALLATION_ID, status: "active", encryptedCredentials: "encrypted", remoteUser: { id: "local-user-one", username: "local-alice", panelRole: "admin" } };
  await store.mutate((state) => { state.accounts.push(account, otherAccount); state.connections.push(connection); });
  const provider = await createSsoProvider({ store, origin: ISSUER, keyPath, connectionClientId: () => "native-cloud-mcp-client" });
  return { directory, dataPath, keyPath, store, provider, account, otherAccount, connection, session: { accountId: ACCOUNT_ID, sessionVersion: 2, authTime: 1_700_000_000 } };
}

async function issue(fixture, overrides = {}, context = null) {
  const url = authorizationUrl(overrides);
  const res = response();
  await fixture.provider.handle(request("GET"), res, url, context ?? { account: fixture.account, session: fixture.session, csrf: "csrf" });
  return { url, res, callback: res.headers.location ? new URL(res.headers.location, ISSUER) : null };
}

async function token(provider, values, contentType) {
  const res = response();
  await provider.handle(request("POST", values, contentType), res, new URL(`${ISSUER}/sso/token`), {});
  return res;
}

async function servers(provider, bearer, options = {}) {
  const req = request(options.method ?? "GET");
  req.headers = { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(options.headers ?? {}) };
  const res = response();
  await provider.handle(req, res, new URL(`${ISSUER}/api/account/servers${options.query ?? ""}`), {});
  return res;
}

async function serverLabel(provider, bearer, connectionId, label, options = {}) {
  const payload = options.raw ?? JSON.stringify({ label });
  const req = Readable.from([Buffer.from(payload)]);
  req.method = options.method ?? "POST";
  req.headers = { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "content-type": options.contentType ?? "application/json" };
  const res = response();
  await provider.handle(req, res, new URL(`${ISSUER}/api/account/servers/${connectionId}/label`), {});
  return res;
}

test("discovery and persisted JWKS expose only the stable RSA public key", async () => {
  const fx = await fixture();
  let res = response();
  assert.equal(await fx.provider.handle(request("GET"), res, new URL(`${ISSUER}/.well-known/openid-configuration`), {}), true);
  assert.equal(res.status, 200);
  const discovery = JSON.parse(res.body);
  assert.equal(discovery.issuer, ISSUER);
  assert.equal(discovery.authorization_endpoint, `${ISSUER}/sso/authorize`);
  assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(discovery.token_endpoint_auth_methods_supported, ["none"]);
  assert.ok(discovery.scopes_supported.includes("panelavo:servers:labels"));

  res = response();
  await fx.provider.handle(request("GET"), res, new URL(`${ISSUER}/sso/jwks`), {});
  const jwks = JSON.parse(res.body);
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0].alg, "RS256");
  assert.equal("d" in jwks.keys[0], false);
  const storedKey = await readFile(fx.keyPath, "utf8");
  assert.match(storedKey, /PRIVATE KEY/);
  if (process.platform !== "win32") assert.equal((await stat(fx.keyPath)).mode & 0o777, 0o600);

  const second = await createSsoProvider({ store: fx.store, origin: ISSUER, keyPath: fx.keyPath });
  const secondResponse = response();
  await second.handle(request("GET"), secondResponse, new URL(`${ISSUER}/sso/jwks`), {});
  assert.equal(JSON.parse(secondResponse.body).keys[0].kid, jwks.keys[0].kid);
  assert.equal(await second.handle(request("GET"), response(), new URL(`${ISSUER}/unrelated`), {}), false);
});

test("authorization validation accepts only the exact native origin callback and safe return path", () => {
  const url = authorizationUrl();
  assert.equal(validateAuthorizationRequest(url, ISSUER).clientId, CLIENT);
  assert.equal(safeSsoReturnPath(`${url.pathname}${url.search}`, ISSUER), `${url.pathname}${url.search}`);
  const serverListUrl = authorizationUrl({ scope: SERVER_LIST_SCOPE });
  assert.equal(validateAuthorizationRequest(serverListUrl, ISSUER).serverList, true);
  const labelUrl = authorizationUrl({ scope: SERVER_LABEL_SCOPE });
  assert.equal(validateAuthorizationRequest(labelUrl, ISSUER).editLabels, true);
  assert.equal(safeSsoReturnPath(`${serverListUrl.pathname}${serverListUrl.search}`, ISSUER), `${serverListUrl.pathname}${serverListUrl.search}`);
  for (const overrides of [
    { redirect_uri: `${CLIENT}/other` },
    { client_id: `${CLIENT}/path`, redirect_uri: `${CLIENT}/path/api/auth/panelavo/callback` },
    { client_id: "https://panel.example:444", redirect_uri: "https://panel.example:444/api/auth/panelavo/callback" },
    { client_id: "https://127.0.0.1", redirect_uri: "https://127.0.0.1/api/auth/panelavo/callback" },
    { response_type: "token" },
    { scope: "openid profile" },
    { code_challenge_method: "plain" },
    { panelavo_user_id: "" },
    { panelavo_installation_id: "not-an-id" },
  ]) assert.throws(() => validateAuthorizationRequest(authorizationUrl(overrides), ISSUER));
  const duplicate = authorizationUrl();
  duplicate.searchParams.append("state", "another-state");
  assert.throws(() => validateAuthorizationRequest(duplicate, ISSUER));
  assert.equal(safeSsoReturnPath("https://evil.example/sso/authorize", ISSUER), null);
});

test("server-list scope issues a hashed read-only capability and keeps legacy exchange unchanged", async () => {
  const fx = await fixture();
  const legacy = await issue(fx);
  let res = await token(fx.provider, { grant_type: "authorization_code", code: legacy.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  let payload = JSON.parse(res.body);
  assert.equal(payload.scope, "openid");
  assert.equal("panelavo_server_list_token" in payload, false);
  assert.equal(fx.store.snapshot().serverListGrants.length, 0);

  const issued = await issue(fx, { scope: SERVER_LIST_SCOPE });
  res = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  assert.equal(res.status, 200);
  payload = JSON.parse(res.body);
  assert.equal(payload.scope, SERVER_LIST_SCOPE);
  assert.match(payload.panelavo_server_list_token, /^psl_[A-Za-z0-9_-]{43}$/);
  assert.ok(payload.panelavo_server_list_expires_at > Date.now());
  assert.ok(payload.panelavo_server_list_expires_at <= Date.now() + 12 * 60 * 60 * 1000);
  const grants = fx.store.snapshot().serverListGrants;
  assert.equal(grants.length, 1);
  assert.equal(grants[0].accountId, ACCOUNT_ID);
  assert.equal(grants[0].sourceConnectionId, CONNECTION_ID);
  assert.equal(grants[0].origin, CLIENT);
  assert.equal(grants[0].installationId, INSTALLATION_ID);
  assert.equal(grants[0].userId, "local-user-one");
  assert.equal(grants[0].mcpClientId, "native-cloud-mcp-client");
  assert.equal("canEditLabels" in grants[0], false);
  assert.equal(grants[0].tokenHash, createHash("sha256").update(payload.panelavo_server_list_token).digest("hex"));
  assert.equal((await readFile(fx.dataPath, "utf8")).includes(payload.panelavo_server_list_token), false);
});

test("server-list capability cannot outlive the Cloud session that authorized it", async () => {
  const fx = await fixture();
  const sessionExpiresAt = Date.now() + 5 * 60 * 1000;
  const issued = await issue(fx, { scope: SERVER_LIST_SCOPE }, {
    account: fx.account,
    session: { ...fx.session, exp: Math.floor(sessionExpiresAt / 1000) },
    csrf: "csrf",
  });
  const res = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  const payload = JSON.parse(res.body);
  assert.ok(payload.panelavo_server_list_expires_at <= sessionExpiresAt);
  assert.equal(fx.store.snapshot().serverListGrants[0].expiresAt, payload.panelavo_server_list_expires_at);
});

test("server-list grants retain three per source without evicting other connected servers", async () => {
  const fx = await fixture();
  const secondConnection = {
    ...fx.connection,
    id: SECOND_CONNECTION_ID,
    installationId: "723e4567-e89b-42d3-a456-426614174000",
  };
  await fx.store.mutate((state) => state.connections.push(secondConnection));
  const exchange = async (connectionId, installationId) => {
    const issued = await issue(fx, { scope: SERVER_LIST_SCOPE, panelavo_connection_id: connectionId, panelavo_installation_id: installationId });
    const res = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
    assert.equal(res.status, 200);
  };

  await exchange(SECOND_CONNECTION_ID, secondConnection.installationId);
  for (let count = 0; count < 4; count += 1) await exchange(CONNECTION_ID, INSTALLATION_ID);

  const grants = fx.store.snapshot().serverListGrants;
  assert.equal(grants.filter((grant) => grant.sourceConnectionId === CONNECTION_ID).length, 3);
  assert.equal(grants.filter((grant) => grant.sourceConnectionId === SECOND_CONNECTION_ID).length, 1);
});

test("server-list endpoint is bearer-only, account-scoped and returns metadata without secrets", async () => {
  const fx = await fixture();
  const otherConnection = {
    ...fx.connection,
    id: "623e4567-e89b-42d3-a456-426614174000",
    accountId: OTHER_ACCOUNT_ID,
    encryptedCredentials: "other-secret",
    remoteUser: { id: "other-local-user", username: "private-owner", panelRole: "super-admin" },
  };
  const second = {
    ...fx.connection,
    id: SECOND_CONNECTION_ID,
    origin: "https://second.example",
    installationId: "723e4567-e89b-42d3-a456-426614174000",
    serverIp: "203.0.113.8",
    region: "Test Region",
    remoteUser: { id: "second-local-user", username: "bob", panelRole: "user" },
    label: "Second server",
  };
  await fx.store.mutate((state) => state.connections.push(otherConnection, second, { ...second, id: "823e4567-e89b-42d3-a456-426614174000", status: "disconnected" }));
  const issued = await issue(fx, { scope: SERVER_LIST_SCOPE });
  const exchange = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  const bearer = JSON.parse(exchange.body).panelavo_server_list_token;

  let res = await servers(fx.provider, null);
  assert.equal(res.status, 401, "a Cloud browser session or missing bearer cannot read the list");
  res = await servers(fx.provider, null, { query: `?token=${encodeURIComponent(bearer)}` });
  assert.equal(res.status, 401, "a bearer token is never accepted from the URL");
  res = await servers(fx.provider, bearer, { query: `?token=${encodeURIComponent(bearer)}` });
  assert.equal(res.status, 200, "query parameters cannot replace or change the bearer grant");
  const body = JSON.parse(res.body);
  assert.equal(body.subject, ACCOUNT_ID);
  assert.equal(body.username, "alice.cloud");
  assert.deepEqual(body.source, { connectionId: CONNECTION_ID, origin: CLIENT, installationId: INSTALLATION_ID, userId: "local-user-one" });
  assert.deepEqual(body.servers.map((server) => server.id).sort(), [CONNECTION_ID, SECOND_CONNECTION_ID].sort());
  assert.equal(body.servers.find((server) => server.id === SECOND_CONNECTION_ID).region, "Test Region");
  assert.equal(body.servers.find((server) => server.id === CONNECTION_ID).serverIp, null);
  assert.equal(body.servers.some((server) => "label" in server), false, "legacy clients receive the exact old server shape");
  assert.deepEqual(Object.keys(body.servers[0]).sort(), ["id", "origin", "serverIp", "region", "localUsername", "status"].sort());
  res = await servers(fx.provider, bearer, { headers: { "x-panelavo-account-servers-version": "2" } });
  const versioned = JSON.parse(res.body);
  assert.equal(versioned.servers.find((server) => server.id === SECOND_CONNECTION_ID).label, "Second server");
  assert.equal(versioned.servers.find((server) => server.id === CONNECTION_ID).label, null);
  for (const forbidden of ["encryptedCredentials", "passwordHash", "panelRole", "accessToken", "refreshToken", "privateKey"]) assert.equal(res.body.includes(forbidden), false);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("label-write scope edits only same-account connection labels and old read grants remain read-only", async () => {
  const fx = await fixture();
  const otherConnection = { ...fx.connection, id: SECOND_CONNECTION_ID, accountId: OTHER_ACCOUNT_ID, origin: "https://other.example", encryptedCredentials: "other-secret" };
  await fx.store.mutate((state) => state.connections.push(otherConnection));
  const exchange = async (scope) => {
    const issued = await issue(fx, { scope });
    const res = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
    return JSON.parse(res.body).panelavo_server_list_token;
  };

  const readOnly = await exchange(SERVER_LIST_SCOPE);
  let res = await serverLabel(fx.provider, readOnly, CONNECTION_ID, "Denied");
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, "insufficient_scope");
  assert.equal(fx.store.snapshot().connections[0].label, undefined);

  const writable = await exchange(SERVER_LABEL_SCOPE);
  assert.equal(fx.store.snapshot().serverListGrants.find((grant) => grant.tokenHash === createHash("sha256").update(writable).digest("hex")).canEditLabels, true);
  res = await serverLabel(fx.provider, writable, CONNECTION_ID, "  Server1  ");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { label: "Server1" });
  assert.equal(fx.store.snapshot().connections[0].label, "Server1");
  assert.equal(fx.store.snapshot().events.at(-1).type, "server.label_changed");

  res = await serverLabel(fx.provider, writable, SECOND_CONNECTION_ID, "Foreign");
  assert.equal(res.status, 404);
  assert.equal(fx.store.snapshot().connections.find((item) => item.id === SECOND_CONNECTION_ID).label, undefined);
  res = await serverLabel(fx.provider, writable, CONNECTION_ID, "x".repeat(81));
  assert.equal(res.status, 400);
  assert.equal(fx.store.snapshot().connections[0].label, "Server1");
  res = await serverLabel(fx.provider, writable, CONNECTION_ID, "   ");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { label: null });
  assert.equal("label" in fx.store.snapshot().connections[0], false);
});

test("label-write endpoint rejects expired or revoked server-list grants", async () => {
  for (const mutation of [
    (state) => { state.serverListGrants[0].expiresAt = Date.now() - 1; },
    (state) => { state.connections[0].status = "disconnected"; state.connections[0].encryptedCredentials = null; },
  ]) {
    const fx = await fixture();
    const issued = await issue(fx, { scope: SERVER_LABEL_SCOPE });
    const exchange = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
    const bearer = JSON.parse(exchange.body).panelavo_server_list_token;
    await fx.store.mutate(mutation);
    const res = await serverLabel(fx.provider, bearer, CONNECTION_ID, "Denied");
    assert.equal(res.status, 401);
    assert.equal(fx.store.snapshot().connections[0].label, undefined);
  }
});

test("server-list endpoint revokes on expiry, account session change, or source connection change", async () => {
  for (const mutation of [
    (state) => { state.serverListGrants[0].expiresAt = Date.now() - 1; },
    (state) => { state.accounts.find((account) => account.id === ACCOUNT_ID).sessionVersion += 1; },
    (state) => { state.connections[0].status = "disconnected"; state.connections[0].encryptedCredentials = null; },
    (state) => { state.connections[0].remoteUser.id = "changed-local-user"; },
    (state) => { state.connections[0].origin = "https://changed.example"; },
    (state) => { state.connections[0].installationId = "923e4567-e89b-42d3-a456-426614174000"; },
  ]) {
    const fx = await fixture();
    const issued = await issue(fx, { scope: SERVER_LIST_SCOPE });
    const exchange = await token(fx.provider, { grant_type: "authorization_code", code: issued.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
    const bearer = JSON.parse(exchange.body).panelavo_server_list_token;
    await fx.store.mutate(mutation);
    const res = await servers(fx.provider, bearer);
    assert.equal(res.status, 401);
  }
});

test("authorization requires a live cloud session and an exact active owned Panelavo connection", async () => {
  const fx = await fixture();
  let result = await issue(fx, {}, {});
  assert.equal(result.res.status, 303);
  assert.match(result.res.headers.location, /^\/login\?next=/);

  result = await issue(fx, { redirect_uri: "https://evil.example/callback" });
  assert.equal(result.res.status, 400);
  assert.equal(result.res.headers.location, undefined, "an invalid redirect is never used");

  result = await issue(fx, { panelavo_user_id: "another-user" });
  assert.equal(result.callback.origin, CLIENT);
  assert.equal(result.callback.searchParams.get("error"), "access_denied");
  assert.equal(result.callback.searchParams.get("state"), "state-value-123");

  result = await issue(fx, {}, { account: fx.otherAccount, session: { accountId: fx.otherAccount.id, sessionVersion: 0 }, csrf: "csrf" });
  assert.equal(result.callback.searchParams.get("error"), "access_denied", "the service owner cannot authorize another account's connection");

  await fx.store.mutate((state) => { state.connections[0].status = "disconnected"; state.connections[0].encryptedCredentials = null; });
  result = await issue(fx);
  assert.equal(result.callback.searchParams.get("error"), "access_denied");
});

test("multiple exact connections render a bounded picker before issuing a code", async () => {
  const fx = await fixture();
  await fx.store.mutate((state) => state.connections.push({ ...fx.connection, id: SECOND_CONNECTION_ID }));
  const result = await issue(fx, { panelavo_connection_id: null });
  assert.equal(result.res.status, 200);
  assert.match(result.res.body, /Choose the server connection/);
  assert.match(result.res.body, new RegExp(CONNECTION_ID));
  assert.match(result.res.body, new RegExp(SECOND_CONNECTION_ID));
  assert.equal(fx.store.snapshot().ssoCodes.length, 0);

  const selected = await issue(fx, { panelavo_connection_id: SECOND_CONNECTION_ID });
  assert.equal(selected.res.status, 303);
  assert.equal(fx.store.snapshot().ssoCodes[0].connectionId, SECOND_CONNECTION_ID);
});

test("one-use PKCE exchange returns a short RS256 identity token with exact binding claims", async () => {
  const fx = await fixture();
  const issued = await issue(fx);
  assert.equal(issued.res.status, 303);
  const code = issued.callback.searchParams.get("code");
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.callback.searchParams.get("state"), "state-value-123");
  const persisted = await readFile(fx.dataPath, "utf8");
  assert.equal(persisted.includes(code), false, "authorization codes are stored only as digests");

  let res = await token(fx.provider, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: "x".repeat(43) });
  assert.equal(res.status, 400);
  assert.equal(fx.store.snapshot().ssoCodes.length, 1, "a wrong verifier does not consume the valid code");
  const exchanges = await Promise.all([1, 2].map(() => token(fx.provider, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER })));
  assert.deepEqual(exchanges.map((item) => item.status).sort(), [200, 400], "serialized exchange permits only one concurrent use");
  res = exchanges.find((item) => item.status === 200);
  const payload = JSON.parse(res.body);
  assert.deepEqual(Object.keys(payload).sort(), ["access_token", "expires_in", "id_token", "scope", "token_type"]);
  assert.equal(payload.token_type, "Bearer");
  assert.equal(payload.expires_in, 120);
  assert.equal("refresh_token" in payload, false);
  assert.match(payload.access_token, /^[A-Za-z0-9_-]{43}$/);

  const [encodedHeader, encodedClaims, signature] = payload.id_token.split(".");
  const header = JSON.parse(Buffer.from(encodedHeader, "base64url"));
  const claims = JSON.parse(Buffer.from(encodedClaims, "base64url"));
  const jwksResponse = response();
  await fx.provider.handle(request("GET"), jwksResponse, new URL(`${ISSUER}/sso/jwks`), {});
  const jwk = JSON.parse(jwksResponse.body).keys[0];
  assert.equal(header.alg, "RS256");
  assert.equal(header.kid, jwk.kid);
  assert.equal(verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedClaims}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signature, "base64url")), true);
  assert.equal(claims.iss, ISSUER);
  assert.equal(claims.aud, CLIENT);
  assert.equal(claims.sub, ACCOUNT_ID);
  assert.equal(claims.nonce, "nonce-value-123");
  assert.equal(claims.auth_time, 1_700_000_000);
  assert.equal(claims.preferred_username, "alice.cloud");
  assert.equal(claims.panelavo_user_id, "local-user-one");
  assert.equal(claims.panelavo_installation_id, INSTALLATION_ID);
  assert.equal(claims.panelavo_connection_id, CONNECTION_ID);
  assert.equal(claims.panelavo_mcp_client_id, "native-cloud-mcp-client");
  assert.ok(claims.exp - claims.iat <= 120);
  assert.equal("role" in claims, false);
  assert.equal("sites" in claims, false);

  res = await token(fx.provider, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  assert.equal(res.status, 400, "an authorization code cannot be replayed");
});

test("direct sign-in selects only the signed-in account's own local identities", async () => {
  const fx = await fixture();
  await fx.store.mutate((state) => {
    state.connections.push({ ...fx.connection, id: SECOND_CONNECTION_ID, remoteUser: { id: "local-user-two", username: "second-local", panelRole: "user" } });
    state.connections.push({ ...fx.connection, id: "623e4567-e89b-42d3-a456-426614174000", accountId: OTHER_ACCOUNT_ID, remoteUser: { id: "other-account-user", username: "private-other-user" } });
  });
  const result = await issue(fx, { panelavo_user_id: null, panelavo_connection_id: null });
  assert.equal(result.res.status, 200);
  assert.match(result.res.body, /second-local/);
  assert.doesNotMatch(result.res.body, /private-other-user/);
  const selected = await issue(fx, { panelavo_user_id: null, panelavo_connection_id: SECOND_CONNECTION_ID });
  assert.equal(selected.res.status, 303);
  assert.equal(fx.store.snapshot().ssoCodes[0].userId, "local-user-two");
});

test("outstanding authorization codes are bounded per cloud account", async () => {
  const fx = await fixture();
  for (let index = 0; index < 22; index += 1) {
    const result = await issue(fx, { state: `state-value-${index.toString().padStart(3, "0")}`, nonce: `nonce-value-${index.toString().padStart(3, "0")}` });
    assert.equal(result.res.status, 303);
  }
  const codes = fx.store.snapshot().ssoCodes;
  assert.equal(codes.length, 20);
  assert.ok(codes.every((code) => code.accountId === ACCOUNT_ID && code.expiresAt > Date.now()));
});

test("token exchange rechecks the account session version and active connection", async () => {
  const fx = await fixture();
  let issued = await issue(fx);
  let code = issued.callback.searchParams.get("code");
  await fx.store.mutate((state) => { state.accounts.find((account) => account.id === ACCOUNT_ID).sessionVersion += 1; });
  let res = await token(fx.provider, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  assert.equal(res.status, 400);

  await fx.store.mutate((state) => { state.accounts.find((account) => account.id === ACCOUNT_ID).sessionVersion = 2; });
  issued = await issue(fx);
  code = issued.callback.searchParams.get("code");
  await fx.store.mutate((state) => { const connection = state.connections[0]; connection.status = "disconnected"; connection.encryptedCredentials = null; });
  res = await token(fx.provider, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER });
  assert.equal(res.status, 400);
});
