import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createAccountSshController } from "./account-ssh.mjs";
import { createCloudManagement, sealCredentials } from "./cloud-management.mjs";
import { ServerAuthorizationError } from "./cloud-remote.mjs";
import { sanitizeConnection } from "./accounts.mjs";
import { renderDashboard } from "./views.mjs";
import { RegistryStore } from "./store.mjs";
import { createActivityStore } from "./activity-store.mjs";

const ORIGIN = "https://panelavo.cloud";
const PANEL = "https://panel.example";
const SECRET = "cloud-management-test-secret-that-is-long-enough";
const INSTALLATION_ID = "123e4567-e89b-42d3-a456-426614174000";
const ALICE = { id: "223e4567-e89b-42d3-a456-426614174000", username: "alice", displayName: "Alice", role: "member", createdAt: new Date(0).toISOString() };
const BOB = { id: "323e4567-e89b-42d3-a456-426614174000", username: "bob", displayName: "Bob", role: "member", createdAt: new Date(0).toISOString() };
const OWNER = { id: "423e4567-e89b-42d3-a456-426614174000", username: "owner", displayName: "Owner", role: "owner", createdAt: new Date(0).toISOString() };

function request(method, values = null) {
  const encoded = values ? new URLSearchParams(values).toString() : "";
  const req = Readable.from(encoded ? [Buffer.from(encoded)] : []);
  req.method = method;
  req.headers = values ? { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } : {};
  return req;
}

function response() {
  return {
    status: null,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers); return this; },
    end(value = "") { this.body += value ? String(value) : ""; return this; },
  };
}

function toolResult(structuredContent) {
  return { structuredContent };
}

function fakeClient(calls = []) {
  return {
    async listTools() { return { tools: [] }; },
    async callTool({ name, arguments: args }) {
      calls.push(name);
      if (name === "panelavo_list_activity") {
        // Two pages of two entries, then nothing new.
        const all = [1, 2, 3, 4].map((seq) => ({ id: `entry-${seq}`, seq, at: `2026-12-17T10:0${seq}:00.000Z`, kind: "files", action: "file-manager.upload", summary: `Uploaded file ${seq}`, site: "Example.com", actor: "local-user", channel: "browser", result: "success" }));
        const rest = all.filter((item) => item.seq > (args?.after ?? 0));
        const page = rest.slice(0, 2);
        return toolResult({ entries: page, cursor: page.at(-1)?.seq ?? 4, more: rest.length > 2 });
      }
      if (name === "panelavo_whoami") return toolResult({ id: "local-user-id", username: "local-user", role: "admin" });
      if (name === "panelavo_get_installation_identity") return toolResult({ installationId: INSTALLATION_ID, version: "1.2.3", publicIp: "8.8.8.8", nickname: " Server 2 ", uptime: { upSince: 1, recordedSince: 1, percent: { day: 100, week: 99.9, month: 99.5 }, outages: [{ from: 5, to: 9 }, { from: "x" }] } });
      if (name === "panelavo_list_sites") return toolResult({ sites: [{ domain: "example.com" }] });
      throw new Error(`Unexpected tool ${name}`);
    },
  };
}

function mockRemote() {
  const calls = { register: [], exchange: [], withClient: [], revoke: [], tools: [] };
  const remote = {
    calls,
    async register(origin, callback, options) {
      calls.register.push({ origin, callback, options });
      return "oauth-client-id";
    },
    async exchange(origin, values, options) {
      calls.exchange.push({ origin, values, options });
      if (values.grant_type === "refresh_token") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { accessToken: "refreshed-access", refreshToken: "refreshed-refresh", expiresAt: Date.now() + 60_000 };
      }
      return { accessToken: "initial-access", refreshToken: "initial-refresh", expiresAt: Date.now() + 60_000 };
    },
    async withClient(connection, credentials, work) {
      calls.withClient.push({ connection, credentials });
      return work(fakeClient(calls.tools));
    },
    async revoke(origin, values) { calls.revoke.push({ origin, values }); },
  };
  return remote;
}

async function fixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-cloud-management-"));
  const dataPath = join(directory, "registry.json");
  const store = new RegistryStore(dataPath);
  await store.load();
  await store.mutate((state) => state.accounts.push(
    { ...ALICE, passwordHash: "hidden", sessionVersion: 0 },
    { ...BOB, passwordHash: "hidden", sessionVersion: 0 },
    { ...OWNER, passwordHash: "hidden", sessionVersion: 0 },
  ));
  const remote = mockRemote();
  const activity = createActivityStore(join(directory, "server-activity"));
  const manager = createCloudManagement({ store, origin: ORIGIN, secret: SECRET, lookupRegion: () => "California, United States", remote, cloudSsh: options.cloudSsh, activity });
  return { manager, remote, store, dataPath, activity };
}

async function begin(manager, account = ALICE, csrf = "alice-csrf", administration = false) {
  const res = response();
  assert.equal(await manager.handle(request("POST", { csrf, origin: PANEL, ...(administration ? { administration: "1" } : {}) }), res, new URL(`${ORIGIN}/servers/connect`), account, csrf), true);
  assert.equal(res.status, 303);
  const continuation = new URL(res.headers.location, ORIGIN);
  assert.equal(continuation.origin, ORIGIN);
  assert.equal(continuation.pathname, "/servers/continue");
  const state = continuation.searchParams.get("state");
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);

  let page = response();
  await manager.handle(request("GET"), page, continuation, BOB, csrf);
  assert.equal(page.status, 400, "another account cannot read the authorization URL");
  page = response();
  await manager.handle(request("GET"), page, continuation, account, "another-session");
  assert.equal(page.status, 400, "another browser session cannot read the authorization URL");

  page = response();
  await manager.handle(request("GET"), page, continuation, account, csrf);
  assert.equal(page.status, 200);
  const href = page.body.match(/href="(https:\/\/[^"<>]+)"/)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(href, "the local continuation page contains an ordinary external authorization link");
  return { res, continuation, state, authorization: new URL(href) };
}

test("OAuth state is one-use, bound to account and session, and stores only encrypted credentials", async () => {
  const { manager, remote, store, dataPath } = await fixture();
  const { authorization, state } = await begin(manager);
  const challenge = authorization.searchParams.get("code_challenge");
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  assert.deepEqual(remote.calls.register, [{ origin: PANEL, callback: `${ORIGIN}/servers/callback`, options: { administration: false } }]);

  const pending = store.snapshot().pendingConnections[0];
  const persistedBefore = await readFile(dataPath, "utf8");
  assert.equal(persistedBefore.includes(state), false, "plain OAuth state is not stored");
  assert.equal(persistedBefore.includes("oauth-client-id"), false, "dynamic client and verifier data are encrypted");
  assert.match(pending.encryptedCredentials, /^v1\./);

  let res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/callback?state=${state}&code=wrong-account`), BOB, "alice-csrf");
  assert.equal(res.status, 400);
  assert.equal(store.snapshot().pendingConnections.length, 1);
  res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/callback?state=${state}&code=wrong-session`), ALICE, "another-session");
  assert.equal(res.status, 400);
  assert.equal(store.snapshot().pendingConnections.length, 1);

  res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/callback?state=${state}&code=authorization-code&iss=${encodeURIComponent(PANEL)}`), ALICE, "alice-csrf");
  assert.equal(res.status, 303);
  assert.match(res.headers.location, /^\/servers\/[0-9a-f-]{36}$/);
  assert.equal(store.snapshot().pendingConnections.length, 0);
  const exchange = remote.calls.exchange.find((call) => call.values.grant_type === "authorization_code");
  assert.ok(exchange);
  assert.deepEqual(exchange.options, { administration: false });
  assert.equal(exchange.values.scope, "panelavo:access");
  assert.equal(createHash("sha256").update(exchange.values.code_verifier).digest("base64url"), challenge, "the callback uses the verifier paired to the advertised PKCE challenge");

  const connection = store.snapshot().connections[0];
  assert.equal(connection.accountId, ALICE.id);
  assert.match(connection.encryptedCredentials, /^v1\./);
  const persistedAfter = await readFile(dataPath, "utf8");
  for (const secret of ["authorization-code", "initial-access", "initial-refresh", exchange.values.code_verifier]) assert.equal(persistedAfter.includes(secret), false);
  const publicRow = sanitizeConnection(connection);
  assert.equal("encryptedCredentials" in publicRow, false);
  assert.equal(JSON.stringify(publicRow).includes("initial-access"), false);

  res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/callback?state=${state}&code=replay`), ALICE, "alice-csrf");
  assert.equal(res.status, 400, "an OAuth callback cannot replay consumed state");
  assert.equal(remote.calls.exchange.filter((call) => call.values.grant_type === "authorization_code").length, 1);
});

test("administration renewal registers, authorizes and exchanges only the explicit admin scope", async () => {
  const { manager, remote, store } = await fixture();
  const { authorization, state } = await begin(manager, ALICE, "alice-csrf", true);
  assert.deepEqual(remote.calls.register, [{ origin: PANEL, callback: `${ORIGIN}/servers/callback`, options: { administration: true } }]);
  assert.equal(authorization.searchParams.get("scope"), "panelavo:access panelavo:server-admin");
  assert.equal(store.snapshot().pendingConnections[0].requestAdministration, true);
  const res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/callback?state=${state}&code=admin-code&iss=${encodeURIComponent(PANEL)}`), ALICE, "alice-csrf");
  assert.equal(res.status, 303);
  const exchange = remote.calls.exchange.find((call) => call.values.grant_type === "authorization_code");
  assert.deepEqual(exchange.options, { administration: true });
  assert.equal(exchange.values.scope, "panelavo:access panelavo:server-admin");
  assert.equal(store.snapshot().connections[0].administrationConsent, true);
});

test("server workspaces enforce owning account even for the service owner and coalesce refreshes", async () => {
  const { manager, remote, store } = await fixture();
  const id = "523e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id,
    accountId: ALICE.id,
    origin: PANEL,
    installationId: INSTALLATION_ID,
    serverIp: "8.8.8.8",
    region: "California, United States",
    version: "1.2.2",
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    connectedAt: new Date(0).toISOString(),
    lastCheckedAt: new Date(0).toISOString(),
    status: "active",
    encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "expired-access", refreshToken: "old-refresh", expiresAt: Date.now() - 1 }, SECRET),
  }));

  for (const account of [BOB, OWNER]) {
    const denied = response();
    await manager.handle(request("GET"), denied, new URL(`${ORIGIN}/servers/${id}`), account, `${account.username}-csrf`);
    assert.equal(denied.status, 404);
  }
  assert.equal(remote.calls.withClient.length, 0, "cross-account requests never reach a remote server");

  const first = response();
  const second = response();
  await Promise.all([
    manager.handle(request("GET"), first, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf"),
    manager.handle(request("GET"), second, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf"),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(remote.calls.exchange.filter((call) => call.values.grant_type === "refresh_token").length, 1, "concurrent requests share one token refresh");
  assert.deepEqual(remote.calls.exchange.find((call) => call.values.grant_type === "refresh_token").options, { administration: false }, "legacy access-only refresh does not expand scope");
  assert.equal(remote.calls.exchange.find((call) => call.values.grant_type === "refresh_token").values.scope, "panelavo:access");
  assert.equal(remote.calls.withClient.length, 2);
  assert.equal(first.body.includes("expired-access"), false);
  assert.equal(first.body.includes("refreshed-access"), false);
  assert.equal(store.snapshot().connections[0].version, "1.2.3");
});

test("refresh validates the administration scope only for a connection that previously consented", async () => {
  const { manager, remote, store } = await fixture();
  const id = "573e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, status: "active", administrationConsent: true,
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    encryptedCredentials: sealCredentials({ clientId: "admin-client", accessToken: "expired", refreshToken: "admin-refresh", expiresAt: Date.now() - 1 }, SECRET),
  }));
  const res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf");
  assert.equal(res.status, 200);
  const refresh = remote.calls.exchange.find((call) => call.values.grant_type === "refresh_token");
  assert.deepEqual(refresh.options, { administration: true });
  assert.equal(refresh.values.scope, "panelavo:access panelavo:server-admin");
});

test("rejected credentials open recovery for the exact server and preserve its approved scopes", async () => {
  const { manager, remote, store } = await fixture();
  const id = "523e4567-e89b-42d3-a456-426614174000";
  const path = `/servers/${id}`;
  const expired = sealCredentials({ clientId: "old-client", accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 }, SECRET);
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, status: "active", label: "Production", administrationConsent: true,
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" }, encryptedCredentials: expired,
  }));
  const { exchange, withClient } = remote;
  remote.exchange = async (...args) => {
    if (args[1].grant_type === "refresh_token") throw new Error("temporary outage");
    return exchange(...args);
  };
  await assert.rejects(manager.withAccountClient(ALICE.id, id, () => assert.fail("work must not start")), /temporary outage/);
  assert.equal(store.snapshot().connections[0].status, "active");
  remote.exchange = async (...args) => {
    if (args[1].grant_type === "refresh_token") throw new ServerAuthorizationError();
    return exchange(...args);
  };
  let res = response();
  await manager.handle(request("GET"), res, new URL(path, ORIGIN), ALICE, "alice-csrf");
  assert.equal(res.status, 200);
  assert.match(res.body, new RegExp(`action="${path}/reconnect"`));
  assert.match(res.body, /Open local sign-in/);
  const rejected = store.snapshot().connections[0];
  assert.equal(rejected.status, "reauthorize");
  assert.equal(rejected.encryptedCredentials, expired);
  const dashboard = renderDashboard({ account: ALICE, connections: [sanitizeConnection(rejected)], csrf: "alice-csrf" });
  assert.match(dashboard, /Reconnect required/);
  assert.match(dashboard, new RegExp(`action="${path}/reconnect"`));
  assert.doesNotMatch(dashboard, /Open in panel/);

  const reconnect = new URL(`${path}/reconnect`, ORIGIN);
  res = response();
  await manager.handle(request("POST", { csrf: "bob-csrf" }), res, reconnect, BOB, "bob-csrf");
  assert.equal(res.status, 404);
  assert.equal(remote.calls.register.length, 0);

  const start = async () => {
    const step = response();
    await manager.handle(request("POST", { csrf: "alice-csrf", origin: "https://ignored.example" }), step, reconnect, ALICE, "alice-csrf");
    assert.equal(step.status, 303);
    const state = new URL(step.headers.location, ORIGIN).searchParams.get("state");
    return new URL(`/servers/callback?state=${state}&code=authorization-code`, ORIGIN);
  };
  const mismatched = await start();
  remote.withClient = async (_connection, _token, work) => work({ async callTool() { return toolResult({ id: "other-user", username: "other-user", role: "admin", installationId: INSTALLATION_ID, version: "1.2.3" }); } });
  res = response();
  await manager.handle(request("GET"), res, mismatched, ALICE, "alice-csrf");
  assert.equal(res.status, 400);
  assert.match(res.body, /local account already linked/);
  assert.deepEqual(store.snapshot().connections, [rejected]);

  remote.withClient = withClient;
  res = response();
  await manager.handle(request("GET"), res, await start(), ALICE, "alice-csrf");
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, path);
  assert.deepEqual(remote.calls.register.at(-1), { origin: PANEL, callback: `${ORIGIN}/servers/callback`, options: { administration: true } });
  assert.equal(remote.calls.exchange.at(-1).values.scope, "panelavo:access panelavo:server-admin");
  assert.equal(remote.calls.revoke.at(-1).values.client_id, "old-client");
  const [renewed] = store.snapshot().connections;
  assert.equal(renewed.id, id);
  assert.equal(renewed.label, "Production");
  assert.equal(renewed.status, "active");
  assert.notEqual(renewed.encryptedCredentials, expired);
  await manager.withAccountClient(ALICE.id, id, (client) => client.listTools());
});

test("removing revokes only the owning grant, leaves the lists, retains safe history, and blocks later management", async () => {
  const { manager, remote, store } = await fixture();
  const id = "623e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id,
    accountId: ALICE.id,
    origin: PANEL,
    installationId: INSTALLATION_ID,
    serverIp: "8.8.8.8",
    region: "California, United States",
    version: "1.2.3",
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    connectedAt: new Date(0).toISOString(),
    lastCheckedAt: new Date(0).toISOString(),
    status: "active",
    encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
  }));

  let res = response();
  await manager.handle(request("POST", { csrf: "bob-csrf" }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), BOB, "bob-csrf");
  assert.equal(res.status, 404);
  assert.equal(remote.calls.revoke.length, 0);

  res = response();
  await manager.handle(request("POST", { csrf: "alice-csrf" }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf");
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/servers");
  assert.deepEqual(remote.calls.revoke, [{ origin: PANEL, values: { client_id: "client", token: "refresh", token_type_hint: "refresh_token" } }]);
  const disconnected = store.snapshot().connections[0];
  assert.equal(disconnected.status, "disconnected");
  assert.equal(disconnected.encryptedCredentials, null);
  assert.equal(sanitizeConnection(disconnected).status, "disconnected");
  assert.ok(disconnected.removedAt, "one step also removes it from the lists");
  assert.ok(store.snapshot().events.some((event) => event.type === "installation.disconnected" && event.accountId === ALICE.id));
  assert.ok(store.snapshot().events.some((event) => event.type === "installation.removed" && event.connectionId === id));

  const managed = response();
  await manager.handle(request("GET"), managed, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf");
  assert.equal(managed.status, 404);
  assert.equal(remote.calls.withClient.length, 0);
});

test("a removal from a page with an old sign-in token asks again with a fresh one", async () => {
  const { manager, remote, store } = await fixture();
  const id = "723e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, serverIp: "8.8.8.8", nickname: "Old box",
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
  }));
  let res = response();
  await manager.handle(request("POST", { csrf: "old-csrf" }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf");
  assert.equal(res.status, 403);
  assert.match(res.body, /Remove Old box\?/);
  assert.match(res.body, new RegExp(`action="/servers/${id}/disconnect"`));
  assert.match(res.body, /name="csrf" value="alice-csrf"/);
  assert.doesNotMatch(res.body, /Try connecting again/);
  assert.equal(store.snapshot().connections[0].status, "active", "nothing changes without a valid token");
  assert.equal(remote.calls.revoke.length, 0);

  res = response();
  await manager.handle(request("POST", { csrf: "alice-csrf" }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf");
  assert.equal(res.status, 303);
  assert.ok(store.snapshot().connections[0].removedAt);
});

test("only a disconnected server can be deleted, and it leaves the lists but keeps its history", async () => {
  const { manager, store } = await fixture();
  const id = "d23e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, serverIp: "8.8.8.8",
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
  }));
  const remove = async (account = ALICE, csrf = "alice-csrf") => { const res = response(); await manager.handle(request("POST", { csrf }), res, new URL(`${ORIGIN}/servers/${id}/delete`), account, csrf); return res; };

  // Still connected: refused, nothing changes.
  assert.equal((await remove()).status, 409);
  assert.equal(store.snapshot().connections[0].removedAt, undefined);

  await store.mutate((state) => { Object.assign(state.connections[0], { status: "disconnected", encryptedCredentials: null }); });
  let card = renderDashboard({ account: ALICE, connections: [sanitizeConnection(store.snapshot().connections[0])], csrf: "alice-csrf" });
  assert.match(card, new RegExp(`action="/servers/${id}/delete"`));
  assert.equal((await remove(BOB, "bob-csrf")).status, 404, "another account cannot delete it");

  const res = await remove();
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/servers");
  const row = store.snapshot().connections[0];
  assert.ok(row.removedAt, "the record stays for history");
  assert.equal(sanitizeConnection(row).removedAt, row.removedAt);
  assert.ok(store.snapshot().events.some((event) => event.type === "installation.removed" && event.connectionId === id));
  // Gone from its own page, and a second delete finds nothing.
  const page = response();
  await manager.handle(request("GET"), page, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf");
  assert.equal(page.status, 404);
  assert.equal((await remove()).status, 404);
});

test("Cloud SSH routes stay account-scoped and disconnect revokes SSH before the OAuth grant", async () => {
  const calls = [];
  const cloudSsh = {
    async request(value) { calls.push({ name: "request", accountId: value.account.id, connectionId: value.connection.id, domain: value.domain }); },
    async model() { return { available: true, reason: null, sites: [{ domain: "example.com", label: "example.com" }], authorizations: [] }; },
    async revokeAll(value) {
      calls.push({ name: "revokeAll", accountId: value.account.id, connectionId: value.connection.id, grantWasLive: Boolean(value.connection.encryptedCredentials) });
    },
  };
  const { manager, remote, store } = await fixture({ cloudSsh });
  const id = "823e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID,
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
    cloudSshAuthorizations: [{ id: "923e4567-e89b-42d3-a456-426614174000", domain: "example.com", status: "approved" }],
  }));

  let res = response();
  await manager.handle(request("POST", { csrf: "bob-csrf", domain: "example.com" }), res, new URL(`${ORIGIN}/servers/${id}/ssh/request`), BOB, "bob-csrf");
  assert.equal(res.status, 404);
  assert.deepEqual(calls, [], "another account never reaches the Cloud SSH controller");

  res = response();
  await manager.handle(request("POST", { csrf: "alice-csrf", domain: "example.com" }), res, new URL(`${ORIGIN}/servers/${id}/ssh/request`), ALICE, "alice-csrf");
  assert.equal(res.status, 200);
  assert.match(res.body, /Cloud SSH approval requested/);
  assert.deepEqual(calls[0], { name: "request", accountId: ALICE.id, connectionId: id, domain: "example.com" });

  res = response();
  await manager.handle(request("POST", { csrf: "alice-csrf" }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf");
  assert.equal(res.status, 303);
  assert.deepEqual(calls[1], { name: "revokeAll", accountId: ALICE.id, connectionId: id, grantWasLive: true });
  assert.equal(remote.calls.revoke.length, 1, "the OAuth grant is revoked after the SSH controller receives its live client");
  assert.equal(store.snapshot().connections[0].encryptedCredentials, null);
});

test("an unreachable server can be removed without its SSH cleanup, only after an explicit second step", async () => {
  const cloudSsh = { async revokeAll() { throw new Error("connect ECONNREFUSED"); } };
  const { manager, remote, store } = await fixture({ cloudSsh });
  const accountCalls = [];
  manager.setAccountSshController({
    async revokeAll() { accountCalls.push("revokeAll"); throw Object.assign(new Error("One or more forced SSH keys still need verified removal before this server can be disconnected."), { sshCleanupPending: true }); },
    async abandonAll(value) { accountCalls.push(`abandonAll:${value.connectionId}`); return 1; },
  });
  const id = "a23e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, serverIp: "203.0.113.9",
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
    cloudSshAuthorizations: [{ id: "b23e4567-e89b-42d3-a456-426614174000", domain: "example.com", status: "approved", encryptedPrivateKey: "sealed" }],
  }));
  const disconnect = async (form) => { const res = response(); await manager.handle(request("POST", { csrf: "alice-csrf", ...form }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf"); return res; };

  // A server that answers must clean up itself: no way around it.
  let probe = "online";
  remote.probe = async () => probe;
  let res = await disconnect({});
  assert.equal(res.status, 400);
  assert.match(res.body, /verified removal/);
  assert.doesNotMatch(res.body, /Remove anyway/);
  assert.equal(store.snapshot().connections[0].status, "active");

  // Offline: the page offers removal without cleanup, and nothing changes yet.
  probe = "offline";
  res = await fixtureClock(() => disconnect({}));
  assert.equal(res.status, 409);
  assert.match(res.body, /Remove anyway/);
  assert.match(res.body, /name="force" value="1"/);
  assert.equal(store.snapshot().connections[0].status, "active");

  // The second step drops the Cloud's keys and grant and records that the server never confirmed.
  res = await fixtureClock(() => disconnect({ force: "1" }));
  assert.equal(res.status, 303);
  const row = store.snapshot().connections[0];
  assert.equal(row.status, "disconnected");
  assert.equal(row.encryptedCredentials, null);
  assert.equal(row.cloudSshAuthorizations[0].status, "revocation_pending");
  assert.equal(row.cloudSshAuthorizations[0].encryptedPrivateKey, null);
  assert.ok(accountCalls.includes(`abandonAll:${id}`));
  assert.ok(store.snapshot().events.some((event) => event.type === "installation.disconnected" && event.withoutServerCleanup === true));
});

test("a server whose approval expired can be removed with its approved SSH keys, offline or not", async () => {
  for (const probe of ["offline", "online"]) {
    const { manager, remote, store } = await fixture();
    remote.probe = async () => probe;
    const id = "e23e4567-e89b-42d3-a456-426614174000";
    await store.mutate((state) => {
      state.connections.push({
        id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, serverIp: "203.0.113.9", nickname: "Old server",
        remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
        status: "reauthorize", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() - 60_000 }, SECRET),
      });
      state.accountSshAuthorizations = [{ id: "b23e4567-e89b-42d3-a456-426614174000", accountId: ALICE.id, connectionId: id, installationId: INSTALLATION_ID, origin: PANEL, serverIp: "203.0.113.9", unixUser: "root", uid: 0, status: "approved", encryptedPrivateKey: "sealed" }];
    });
    const account = store.snapshot().accounts.find((row) => row.id === ALICE.id);
    manager.setAccountSshController(createAccountSshController({ store, secret: SECRET, management: manager }));
    const disconnect = async (form) => { const res = response(); await manager.handle(request("POST", { csrf: "alice-csrf", ...form }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf", account); return res; };

    let res = await disconnect({});
    assert.equal(res.status, 409);
    assert.match(res.body, /Remove Old server without its cleanup/);
    assert.match(res.body, probe === "offline" ? /cannot be reached/ : /approval of Panelavo Cloud on this server has expired/);
    assert.doesNotMatch(res.body, /connection changed/, "the page explains itself without an internal error");
    assert.equal(store.snapshot().connections[0].status, "reauthorize");
    assert.equal(store.snapshot().accountSshAuthorizations[0].encryptedPrivateKey, "sealed", "nothing changes before the second step");

    res = await disconnect({ force: "1" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, "/servers");
    const state = store.snapshot();
    assert.equal(state.connections[0].status, "disconnected");
    assert.ok(state.connections[0].removedAt);
    assert.equal(state.connections[0].encryptedCredentials, null);
    assert.equal(state.accountSshAuthorizations[0].status, "revocation_pending");
    assert.equal(state.accountSshAuthorizations[0].encryptedPrivateKey, null);
  }
});

test("forced removal is refused while the server answers", async () => {
  const { manager, remote, store } = await fixture();
  let abandoned = false;
  manager.setAccountSshController({ async revokeAll() {}, async abandonAll() { abandoned = true; } });
  const id = "c23e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID,
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
  }));
  remote.probe = async () => "online";
  const res = response();
  await manager.handle(request("POST", { csrf: "alice-csrf", force: "1" }), res, new URL(`${ORIGIN}/servers/${id}/disconnect`), ALICE, "alice-csrf");
  assert.equal(res.status, 409);
  assert.match(res.body, /answers again/);
  assert.equal(abandoned, false);
  assert.equal(store.snapshot().connections[0].status, "active");
});

test("server workspace opens the exact linked manager in a new tab without preparing an embedded interface", async () => {
  const { manager, remote, store } = await fixture();
  const id = "723e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID,
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
  }));
  const res = response();
  await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf");
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.body, /<iframe/);
  assert.match(res.body, new RegExp(`href="https://panel\\.example/api/auth/panelavo/start\\?connection=${id}" target="_blank" rel="noopener noreferrer"`));
  assert.match(res.body, /server rechecks the selected connection, current permissions, and MFA/);
  assert.match(res.body, /Cloud SSH/);
  assert.equal(remote.calls.tools.includes("panelavo_prepare_cloud_interface"), false);
  assert.equal(res.body.includes("refreshed-access"), false);
  const oldAction = response();
  await manager.handle(request("POST", { csrf: "alice-csrf", action: "terminal", command: "whoami" }), oldAction, new URL(`${ORIGIN}/servers/${id}/action`), ALICE, "alice-csrf");
  assert.equal(oldAction.status, 405, "management now uses the native server's own APIs and permissions");
});


test("server overview reads live panel data, deep-links websites and restarts only through the panel's own tool", async () => {
  const { manager, remote, store } = await fixture();
  const id = "823e4567-e89b-42d3-a456-426614174000";
  await store.mutate((state) => state.connections.push({
    id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID,
    remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" },
    status: "active", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000 }, SECRET),
  }));
  const calls = [];
  remote.withClient = async (_connection, _credentials, work) => work({
    async listTools() { return { tools: ["panelavo_list_sites", "panelavo_get_server_resources", "panelavo_restart_site"].map((name) => ({ name })) }; },
    async callTool({ name, arguments: args }) {
      calls.push({ name, args });
      if (name === "panelavo_whoami") return toolResult({ id: "local-user-id", username: "local-user", role: "admin" });
      if (name === "panelavo_get_installation_identity") return toolResult({ installationId: INSTALLATION_ID, version: "0.1.344", publicIp: "8.8.8.8" });
      if (name === "panelavo_get_server_resources") return toolResult({ uptimeSeconds: 90_000, cpu: { usedPercent: 12, cores: 4, load1: 0.5 }, memory: { usedPercent: 93, usedBytes: 7e9, totalBytes: 8e9 }, disk: { usedPercent: 40, usedBytes: 4e10, totalBytes: 1e11 }, websites: [{ domain: "app.example.com", cpuPercent: 3, memoryBytes: 2e8 }] });
      if (name === "panelavo_list_sites") return toolResult({ sites: [
        { domain: "app.example.com", type: "nodejs", uptime: { status: "down" } },
        { domain: "blog.example.com", type: "php", label: "<b>Blog</b>" },
        { domain: "../etc", type: "nodejs" },
      ] });
      if (name === "panelavo_restart_site") return toolResult({ ok: true });
      throw new Error(`Unexpected tool ${name}`);
    },
  });
  const page = response();
  await manager.handle(request("GET"), page, new URL(`${ORIGIN}/servers/${id}`), ALICE, "alice-csrf");
  assert.equal(page.status, 200);
  assert.match(page.body, /Overview/);
  assert.match(page.body, /93%/);
  assert.match(page.body, /meter-danger/);
  assert.match(page.body, new RegExp(`start\\?connection=${id}&amp;path=%2Fsites%2Fapp\\.example\\.com`));
  assert.match(page.body, /&lt;b&gt;Blog&lt;\/b&gt;/);
  assert.doesNotMatch(page.body, /\.\.\/etc/);
  assert.match(page.body, /1 down/);
  assert.equal((page.body.match(/sites\/restart/g) ?? []).length, 1, "only Node.js and Docker sites offer a restart");

  const bad = response();
  await manager.handle(request("POST", { csrf: "alice-csrf", domain: "app.example.com", runtime: "bash" }), bad, new URL(`${ORIGIN}/servers/${id}/sites/restart`), ALICE, "alice-csrf");
  assert.match(bad.body, /Choose a website application to restart/);
  assert.equal(calls.some((call) => call.name === "panelavo_restart_site"), false);

  const forged = response();
  await manager.handle(request("POST", { csrf: "bob-csrf", domain: "app.example.com", runtime: "pm2" }), forged, new URL(`${ORIGIN}/servers/${id}/sites/restart`), ALICE, "alice-csrf");
  assert.equal(forged.status, 403);

  const done = response();
  await manager.handle(request("POST", { csrf: "alice-csrf", domain: "APP.example.com", runtime: "pm2" }), done, new URL(`${ORIGIN}/servers/${id}/sites/restart`), ALICE, "alice-csrf");
  assert.match(done.body, /Restarted app\.example\.com/);
  assert.deepEqual(calls.find((call) => call.name === "panelavo_restart_site").args, { domain: "app.example.com", runtime: "pm2" });
  assert.ok(store.snapshot().events.some((item) => item.type === "site.restarted" && item.connectionId === id && item.domain === "app.example.com"));

  const other = response();
  await manager.handle(request("POST", { csrf: "bob-csrf", domain: "app.example.com", runtime: "pm2" }), other, new URL(`${ORIGIN}/servers/${id}/sites/restart`), BOB, "bob-csrf");
  assert.equal(other.status, 404);
});

test("server state comes from the ten-minute sync, never from a page view, and stays private to its account", async () => {
  const { manager, remote, store, activity } = await fixture();
  await begin(manager);
  const id = "323e4567-e89b-42d3-a456-426614174000";
  const row = { id, accountId: ALICE.id, origin: PANEL, installationId: INSTALLATION_ID, serverIp: "8.8.8.8", version: "0.1.209", status: "active", remoteUser: { id: "local-user-id", username: "local-user", panelRole: "admin" }, lastCheckedAt: "2026-11-25T14:33:31.750Z", encryptedCredentials: sealCredentials({ clientId: "client", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 600_000 }, SECRET) };
  await store.mutate((state) => state.connections.push(row));
  let state = "offline";
  let probes = 0;
  remote.probe = async () => { probes += 1; return state; };
  const read = async (path = "/status", account = ALICE) => { const res = response(); await manager.handle(request("GET"), res, new URL(`${ORIGIN}/servers/${id}${path}`), account, "csrf"); return res; };

  assert.deepEqual(JSON.parse((await read()).body), { state: null, stateCheckedAt: null, version: "0.1.209", lastCheckedAt: row.lastCheckedAt });
  assert.equal(probes + remote.calls.withClient.length, 0, "reading the status contacts nobody");
  assert.equal((await read("/status", BOB)).status, 404);

  // The server cannot be reached: the sync records why, from a health check.
  const realWithClient = remote.withClient;
  remote.withClient = async () => { throw new Error("connect ECONNREFUSED"); };
  assert.deepEqual(await manager.syncAll(), { [id]: "offline" });
  const offline = JSON.parse((await read()).body);
  assert.equal(offline.state, "offline");
  assert.ok(offline.stateCheckedAt);

  // Back online: the sync reads the server's own nickname and uptime record.
  remote.withClient = realWithClient;
  state = "online";
  assert.deepEqual(await manager.syncAll(), { [id]: "online" });
  const synced = store.snapshot().connections.find((item) => item.id === id);
  assert.equal(synced.state, "online");
  assert.equal(synced.nickname, "Server 2");
  assert.equal(synced.uptime.percent.month, 99.5);
  assert.notEqual(synced.version, "0.1.209");
  assert.ok(Date.parse(synced.lastCheckedAt) > Date.parse(row.lastCheckedAt));
  assert.equal(JSON.parse((await read()).body).state, "online");
  // The list pages read rows through sanitizeConnection: it must keep what the sync stored.
  const listed = sanitizeConnection(synced);
  assert.equal(listed.state, "online");
  assert.equal(listed.stateCheckedAt, synced.stateCheckedAt);
  assert.equal(listed.uptime.percent.month, 99.5);
  assert.equal(sanitizeConnection({ ...synced, state: "bogus" }).state, null);
  const listPage = renderDashboard({ account: ALICE, connections: [listed], csrf: "alice-csrf" });
  assert.match(listPage, />Online</);
  assert.doesNotMatch(listPage, />Pending</);

  // The same sync copies the server's activity log, page by page, from its cursor.
  assert.deepEqual((await activity.list([id])).map((item) => [item.summary, item.site, item.connectionId]), [1, 2, 3, 4].map((seq) => [`Uploaded file ${seq}`, "example.com", id]));
  assert.equal(await activity.cursor(id), 4);
  const before = remote.calls.tools.filter((name) => name === "panelavo_list_activity").length;
  await manager.syncAll();
  assert.equal((await activity.list([id])).length, 4, "entries are not copied twice");
  assert.equal(remote.calls.tools.filter((name) => name === "panelavo_list_activity").length, before + 1);
});

// Moves past the 20 seconds during which a check is shared.
async function fixtureClock(work) {
  const now = Date.now;
  Date.now = () => now() + 21_000;
  try { return await work(); } finally { Date.now = now; }
}
