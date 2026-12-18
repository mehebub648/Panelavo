import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { RegistryStore } from "./store.mjs";
import { createRegistryServer, hashPassword } from "./server.mjs";
import { policyControlId } from "./access-policy.mjs";
import { totp } from "./mfa.mjs";
import {
  renderAccount,
  renderAppApproval,
  renderChatgpt,
  renderPermissions,
  renderSshAccess,
  renderDashboard,
  renderFullServerWorkspace,
  renderHome,
  renderLogin,
  renderOwner,
  renderPrivacy,
  renderSignup,
  renderSwitchServer,
} from "./views.mjs";

const views = {
  renderHome: () => "home",
  renderPrivacy: () => "privacy",
  renderLogin: (model) => JSON.stringify(model),
  renderSignup: (model) => JSON.stringify(model),
  renderSwitchServer: (model) => JSON.stringify(model),
  renderDashboard: (model) => JSON.stringify(model),
  renderOwner: (model) => JSON.stringify(model),
  renderAccount: (model) => JSON.stringify(model),
};

async function start(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-registry-"));
  const dataPath = join(directory, "registry.json");
  const store = new RegistryStore(dataPath);
  const passwordHash = await hashPassword("correct horse battery staple", Buffer.alloc(16, 7));
  const server = await createRegistryServer({
    origin: "https://panelavo.cloud",
    adminUser: "owner",
    passwordHash,
    sessionSecret: "a-test-secret-that-is-at-least-32-characters",
    dataPath,
    store,
    requireRecentAuth: false,
    views,
    lookupRegion: (serverIp) => ({
      "8.8.8.8": "California, United States",
      "1.1.1.1": "Queensland, Australia",
      "2606:4700:4700::1111": "California, United States",
    })[serverIp] ?? null,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, store, dataPath, passwordHash };
}

async function request(base, path, options = {}) {
  return fetch(`${base}${path}`, { redirect: "manual", ...options });
}

function form(values) {
  return { headers: { origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) };
}

test("native feedback requires an active installation token and is visible only in the owner's inbox", async (t) => {
  const fx = await start();
  t.after(() => new Promise((resolve) => fx.server.close(resolve)));
  const installationId = "123e4567-e89b-42d3-a456-426614174000", token = "b".repeat(64);
  const tokenHash = createHmac("sha256", "a-test-secret-that-is-at-least-32-characters").update(`report:${token}`).digest("hex");
  await fx.store.mutate((state) => {
    state.installations.push({ id: installationId, tokenHash, status: "active", disconnectedAt: null });
    state.accounts.push({ id: "223e4567-e89b-42d3-a456-426614174000", username: "member", passwordHash: fx.passwordHash, role: "member", sessionVersion: 0 });
  });
  const path = `/api/v1/installations/${installationId}/feedback`;
  const report = { category: "improvement", title: "<script>bad()</script>", description: "Offer a clearer missing-tool explanation.", version: "0.1.209" };
  const send = (data = report, authorization = `Bearer ${token}`) => request(fx.base, path, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(data) });
  assert.equal((await send(report, "Bearer wrong")).status, 401);
  assert.equal((await send({ ...report, serverId: installationId })).status, 400);
  let response = await send();
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal(receipt.status, "received");
  assert.equal((await (await send()).json()).reportId, receipt.reportId);
  assert.equal(fx.store.snapshot().feedbackReports.length, 1);
  response = await request(fx.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const ownerCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fx.base, "/admin", { headers: { cookie: ownerCookie } });
  const model = await response.json();
  assert.equal(model.feedbackReports[0].id, receipt.reportId);
  assert.equal(model.feedbackReports[0].installationId, installationId);
  assert.equal("fingerprint" in model.feedbackReports[0], false);
  const html = renderOwner(model);
  const mark = (cookie, status) => { const options = form({ csrf: model.csrf, status }); return request(fx.base, `/admin/reports/${receipt.reportId}`, { method: "POST", ...options, headers: { ...options.headers, cookie } }); };
  assert.equal((await mark(ownerCookie, "resolved")).status, 303);
  assert.equal(fx.store.snapshot().feedbackReports[0].status, "resolved");
  assert.equal((await mark(ownerCookie, "deleted")).status, 400);
  assert.equal((await mark("", "received")).status, 401);
  for (const label of ["Bug reports", "Panelavo limitations", "Improvement suggestions"]) assert.match(html, new RegExp(label));
  assert.equal(html.includes("<script>bad()</script>"), false);
  assert.match(html, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.match(renderPrivacy(), /Optional issue reports and suggestions/);
  response = await request(fx.base, "/login", { method: "POST", ...form({ username: "member", password: "correct horse battery staple" }) });
  const memberCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fx.base, "/admin", { headers: { cookie: memberCookie } });
  assert.equal(response.status, 403);
  response = await request(fx.base, "/servers", { headers: { cookie: memberCookie } });
  assert.equal("feedbackReports" in await response.json(), false);
  await fx.store.mutate((state) => { state.installations[0].status = "suspended"; });
  assert.equal((await send({ ...report, title: "A new report" })).status, 409);
});

test("the owner's server list hides removed servers and removes a gone registration", async (t) => {
  const fx = await start();
  t.after(() => new Promise((resolve) => fx.server.close(resolve)));
  const gone = "323e4567-e89b-42d3-a456-426614174000", used = "423e4567-e89b-42d3-a456-426614174000", onlyRemoved = "523e4567-e89b-42d3-a456-426614174000";
  const member = "623e4567-e89b-42d3-a456-426614174000", token = "c".repeat(64);
  const tokenHash = createHmac("sha256", "a-test-secret-that-is-at-least-32-characters").update(`report:${token}`).digest("hex");
  await fx.store.mutate((state) => {
    state.accounts.push({ id: member, username: "member", passwordHash: fx.passwordHash, role: "member", sessionVersion: 0 });
    state.installations.push({ id: gone, tokenHash, status: "active", serverIp: "8.8.8.8", disconnectedAt: null });
    state.installations.push({ id: used, tokenHash: null, status: "active", serverIp: "1.1.1.1", disconnectedAt: null });
    state.connections.push({ id: "723e4567-e89b-42d3-a456-426614174000", accountId: member, installationId: gone, origin: "https://panel.gone.example", status: "disconnected", removedAt: "2026-12-18T00:00:00.000Z" });
    state.connections.push({ id: "823e4567-e89b-42d3-a456-426614174000", accountId: member, installationId: used, origin: "https://panel.used.example", status: "active" });
    state.connections.push({ id: "923e4567-e89b-42d3-a456-426614174000", accountId: member, installationId: onlyRemoved, origin: "https://panel.old.example", serverIp: "9.9.9.9", status: "disconnected", removedAt: "2026-12-18T00:00:00.000Z" });
  });
  let response = await request(fx.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  const load = async () => (await request(fx.base, "/admin", { headers: { cookie } })).json();
  let model = await load();
  assert.deepEqual(model.installations.map((item) => item.id).sort(), [gone, used], "a server only removed connections point to is gone");
  assert.equal(model.connections.length, 1);
  const html = renderOwner(model);
  assert.match(html, new RegExp(`action="/admin/installations/${gone}/remove"`));
  assert.doesNotMatch(html, new RegExp(`/admin/installations/${used}/remove`), "no Remove while an account uses it");
  const remove = (id, csrf = model.csrf) => { const options = form({ csrf }); return request(fx.base, `/admin/installations/${id}/remove`, { method: "POST", ...options, headers: { ...options.headers, cookie } }); };
  assert.equal((await remove(gone, "x".repeat(64))).status, 403);
  assert.equal((await remove(used)).status, 409);
  assert.equal((await remove(gone)).status, 303);
  const record = fx.store.snapshot().installations.find((item) => item.id === gone);
  assert.ok(record.removedAt);
  assert.equal(record.tokenHash, null, "its passive reporting stops");
  model = await load();
  assert.deepEqual(model.installations.map((item) => item.id), [used]);
  assert.equal((await remove(gone)).status, 404);
  const report = await request(fx.base, `/api/v1/installations/${gone}/feedback`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ category: "bug", title: "t", description: "d", version: "0.1.0" }) });
  assert.equal(report.status, 401);
});

test("browser form policy preserves same-origin sign-in while opaque and foreign requests stay blocked", async (t) => {
  const fixture = await start({ views: { ...views, renderLogin } });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  let response = await request(fixture.base, "/login");
  assert.equal(response.headers.get("referrer-policy"), "same-origin", "no-referrer makes Chrome send an opaque Origin on ordinary form posts");
  const before = structuredClone(fixture.store.snapshot());
  for (const origin of [undefined, "null", "https://elsewhere.example", "https://panelavo.cloud.elsewhere.example"]) {
    const headers = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", referer: "https://panelavo.cloud/login" };
    if (origin !== undefined) headers.origin = origin;
    response = await request(fixture.base, "/login", { method: "POST", headers, body: new URLSearchParams({ username: "owner", password: "correct horse battery staple" }) });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("set-cookie"), null, "unverified requests never authenticate");
    assert.match(response.headers.get("content-type"), /^text\/html/);
    assert.match(await response.text(), /Please try again from this refreshed page/);
  }
  assert.deepEqual(fixture.store.snapshot(), before);

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple", next: "/chatgpt" }) });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/chatgpt");
  assert.match(response.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax/);
});

test("native browser confirmation requires login, same-origin CSRF POST and an explicit validated decision", async (t) => {
  const decisions = [], reviews = [], opaque = "a".repeat(32);
  const fixture = await start({ nativeApprovals: {
    get: async input => { reviews.push(input); return { domain: "example.com", tool: "panelavo_manage_site_section", section: "security", action: "basic-auth", enabled: true, phrase: "example.com", expiresAt: Date.now() + 120_000 }; },
    decide: async input => { decisions.push(input); return input.decision === "approve" && input.confirm === "yes" && input.confirmation === "example.com"; },
  } });
  t.after(() => new Promise(resolve => fixture.server.close(resolve)));
  const path = `/chatgpt/native-approvals/${opaque}`;
  let response = await request(fixture.base, path);
  assert.equal(response.status, 303); assert.match(response.headers.get("location"), /^\/login\?next=/);
  assert.equal(new URL(response.headers.get("location"), fixture.base).searchParams.get("next"), path);
  assert.equal(reviews.length, 0);
  response = await request(fixture.base, path, { method: "POST", ...form({ decision: "approve" }) });
  assert.equal(response.status, 401);
  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  response = await request(fixture.base, path, { headers: { cookie } });
  const html = await response.text();
  assert.equal(response.status, 200); assert.match(html, /Type <strong>example.com/);
  assert.equal(decisions.length, 0, "GET does not record any decision");
  for (const invalid of [{ origin: "https://foreign.example", csrf }, { origin: "https://panelavo.cloud", csrf: "wrong" }]) {
    response = await request(fixture.base, path, { method: "POST", headers: { cookie, origin: invalid.origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: invalid.csrf, decision: "approve", confirm: "yes", confirmation: "example.com" }) });
    assert.equal(response.status, 403);
  }
  assert.equal(decisions.length, 0);
  response = await request(fixture.base, path, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, decision: "approve", confirm: "yes", confirmation: "example.com" }) });
  assert.equal(response.status, 200); assert.match(await response.text(), /Nothing has run yet/);
  assert.equal(decisions.length, 1); assert.equal(decisions[0].accountId, reviews[0].accountId);
});

test("MFA enrollment preserves existing accounts and gates privilege expansion behind a current second factor", async (t) => {
  const fixture = await start({ requireRecentAuth: true });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  let cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  let csrf = (await response.json()).csrf;
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  const serverPath = `/servers/${serverId}`;

  response = await request(fixture.base, serverPath);
  assert.equal(new URL(response.headers.get("location"), "https://panelavo.cloud").searchParams.get("next"), serverPath);
  response = await request(fixture.base, `${serverPath}/reconnect`, { method: "POST", ...form({ csrf }), headers: { ...form({ csrf }).headers, cookie } });
  assert.equal(response.headers.get("location"), `/account?next=${encodeURIComponent(serverPath)}`);
  response = await request(fixture.base, response.headers.get("location"), { headers: { cookie } });
  assert.equal((await response.json()).next, serverPath);

  response = await request(fixture.base, "/admin/clients", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, name: "Blocked before MFA" }) });
  assert.equal(response.headers.get("location"), "/account?next=%2Fadmin");
  assert.equal(fixture.store.snapshot().clients.length, 0);

  response = await request(fixture.base, "/account/mfa", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, operation: "start", currentPassword: "correct horse battery staple" }) });
  assert.equal(response.headers.get("location"), "/account?mfa=setup");
  response = await request(fixture.base, "/account", { headers: { cookie } });
  const setupPage = await response.json();
  assert.match(setupPage.mfaSetup.secret, /^[A-Z2-7]+$/);
  assert.equal(JSON.stringify(fixture.store.snapshot()).includes(setupPage.mfaSetup.secret), false);
  assert.equal(fixture.store.snapshot().accounts[0].mfaPending.uri, undefined);

  response = await request(fixture.base, "/account/mfa", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, operation: "confirm", currentPassword: "correct horse battery staple", mfaCode: totp(setupPage.mfaSetup.secret) }) });
  assert.equal(response.status, 200);
  const enabled = await response.json();
  assert.equal(enabled.account.mfaEnabled, true);
  assert.equal(enabled.recoveryCodes.length, 10);
  assert.equal(JSON.stringify(fixture.store.snapshot()).includes(enabled.recoveryCodes[0]), false);
  cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  csrf = (await response.json()).csrf;
  response = await request(fixture.base, "/account/reauthenticate", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, serverId, currentPassword: "correct horse battery staple", mfaCode: totp(setupPage.mfaSetup.secret) }) });
  assert.equal(response.headers.get("location"), serverPath);
  cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  csrf = (await response.json()).csrf;
  response = await request(fixture.base, "/admin/clients", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, name: "Allowed after MFA" }) });
  assert.equal(response.status, 303);
  assert.equal(fixture.store.snapshot().clients.length, 1);

  response = await request(fixture.base, "/account/mfa", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, operation: "regenerate", currentPassword: "correct horse battery staple", mfaCode: totp(setupPage.mfaSetup.secret) }) });
  assert.equal(response.status, 200);
  const regenerated = await response.json();
  assert.equal(regenerated.recoveryCodes.length, 10);
  assert.notDeepEqual(regenerated.recoveryCodes, enabled.recoveryCodes);
  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple", mfaCode: enabled.recoveryCodes[0] }) });
  assert.equal(response.status, 401, "replaced recovery codes stop working immediately");
  const recoveryCount = fixture.store.snapshot().accounts[0].mfa.recoveryCodeHashes.length;
  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple", mfaCode: regenerated.recoveryCodes[0] }) });
  assert.equal(response.status, 303);
  assert.equal(fixture.store.snapshot().accounts[0].mfa.recoveryCodeHashes.length, recoveryCount - 1);
});

test("owner auth, CSRF, enrollment, version history, disconnect, erase, and persistence", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));

  let response = await request(fixture.base, "/servers");
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/login?next=%2Fservers");

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "wrong" }) });
  assert.equal(response.status, 401);

  response = await request(fixture.base, "/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: "owner", password: "correct horse battery staple" }) });
  assert.equal(response.status, 403, "form posts require the canonical origin");

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  assert.equal(response.status, 303);
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];

  response = await request(fixture.base, "/admin/clients", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: "wrong", name: "Example" }) });
  assert.equal(response.status, 403);

  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const dashboard = await response.json();
  const csrf = dashboard.csrf;
  assert.match(csrf, /^[0-9a-f]{64}$/);

  response = await request(fixture.base, "/admin/clients", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, name: "Client A", reference: "A-1", notes: "Internal note" }) });
  assert.equal(response.status, 303);
  const clientId = fixture.store.snapshot().clients[0].id;

  response = await request(fixture.base, `/admin/clients/${clientId}/invites`, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf }) });
  assert.equal(response.status, 200);
  const inviteDashboard = await response.json();
  const code = inviteDashboard.invite.code;
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(JSON.stringify(fixture.store.snapshot()).includes(code), false, "plaintext invite must not be stored");

  const installationId = "123e4567-e89b-42d3-a456-426614174000";
  const reportToken = "a".repeat(64);
  const registration = { code, installationId, token: reportToken, version: "0.1.184", label: "Primary server" };

  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...registration, server: "forbidden" }) });
  assert.equal(response.status, 400, "unknown registration fields must be rejected");

  for (const field of ["code", "installationId", "token", "version"]) {
    response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...registration, [field]: [registration[field]] }) });
    assert.equal(response.status, 400, `${field} arrays must not pass string validation by coercion`);
  }
  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...registration, serverIp: ["8.8.8.8"] }) });
  assert.equal(response.status, 400, "serverIp arrays must not pass string validation by coercion");

  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(registration) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(fixture.store.snapshot().installations[0].tokenHash === reportToken, false);
  assert.equal(fixture.store.snapshot().installations[0].serverIp, null, "loopback request addresses are never persisted");
  assert.equal("label" in fixture.store.snapshot().installations[0], false, "obsolete labels are accepted but ignored for new records");

  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...registration, serverIp: "8.8.8.8" }) });
  assert.equal(response.status, 200, "an identical uncertain retry is idempotent");
  assert.equal(fixture.store.snapshot().installations.length, 1);
  assert.equal(fixture.store.snapshot().installations[0].serverIp, "8.8.8.8", "an exact retry may enrich missing address metadata");
  assert.equal(fixture.store.snapshot().installations[0].region, "California, United States");
  await fixture.store.mutate((state) => { state.installations[0].label = "Preserved legacy label"; });

  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...registration, serverIp: "10.0.0.1" }) });
  assert.equal(response.status, 400, "explicit private registration addresses are rejected");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${"b".repeat(64)}`, "content-type": "application/json" }, body: JSON.stringify({ version: "0.1.185" }) });
  assert.equal(response.status, 401);

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: JSON.stringify({ version: "0.1.185" }) });
  assert.equal(response.status, 200);
  assert.equal(fixture.store.snapshot().installations[0].version, "0.1.185");
  assert.ok(fixture.store.snapshot().events.some((item) => item.type === "installation.version_changed" && item.fromVersion === "0.1.184"));
  assert.equal(fixture.store.snapshot().installations[0].serverIp, "8.8.8.8", "legacy reports preserve a previously validated address when no public request address is available");
  assert.equal(fixture.store.snapshot().installations[0].label, "Preserved legacy label", "obsolete stored fields are preserved during reports");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json", "x-real-ip": "10.0.0.1" }, body: JSON.stringify({ version: "0.1.185" }) });
  assert.equal(response.status, 200);
  assert.equal(fixture.store.snapshot().installations[0].serverIp, "8.8.8.8", "private forwarded addresses are not persisted");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: JSON.stringify({ version: "0.1.185", serverIp: "192.168.1.10" }) });
  assert.equal(response.status, 400, "explicit private report addresses are rejected");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: JSON.stringify({ version: "0.1.185", serverIp: "2606:4700:4700::1111" }) });
  assert.equal(response.status, 200);
  assert.equal(fixture.store.snapshot().installations[0].serverIp, "2606:4700:4700::1111");
  assert.equal(fixture.store.snapshot().installations[0].region, "California, United States");
  assert.ok(fixture.store.snapshot().events.some((item) => item.type === "server.address_changed" && item.fromIp === "8.8.8.8" && item.toIp === "2606:4700:4700::1111"));

  const persisted = JSON.parse(await readFile(fixture.dataPath, "utf8"));
  assert.equal(persisted.installations[0].version, "0.1.185");
  const reloaded = new RegistryStore(fixture.dataPath);
  await reloaded.load();
  assert.equal(reloaded.snapshot().installations[0].serverIp, "2606:4700:4700::1111");
  assert.equal(reloaded.snapshot().installations[0].region, "California, United States");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: JSON.stringify({ version: "0.1.185", serverIp: "9.9.9.9" }) });
  assert.equal(response.status, 200);
  assert.equal(fixture.store.snapshot().installations[0].serverIp, "9.9.9.9");
  assert.equal(fixture.store.snapshot().installations[0].region, null, "unknown lookup results clear the region when the address changes");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json", "x-real-ip": "1.1.1.1" }, body: JSON.stringify({ version: "0.1.185" }) });
  assert.equal(response.status, 200);
  assert.equal(fixture.store.snapshot().installations[0].serverIp, "1.1.1.1", "legacy reports infer a public address from the trusted loopback proxy");
  assert.equal(fixture.store.snapshot().installations[0].region, "Queensland, Australia");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: JSON.stringify({ version: ["0.1.186"] }) });
  assert.equal(response.status, 400);

  const disconnects = await Promise.all([1, 2].map(() => request(fixture.base, `/api/v1/installations/${installationId}/disconnect`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: "{}" })));
  assert.deepEqual(disconnects.map((item) => item.status).sort(), [200, 401], "token revocation is serialized and cannot replay");
  assert.equal(fixture.store.snapshot().installations[0].tokenHash, null);

  response = await request(fixture.base, `/admin/installations/${installationId}/status`, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, status: "active" }) });
  assert.equal(response.status, 409, "a disconnected installation cannot be reactivated after its reporting token was revoked");
  assert.equal(fixture.store.snapshot().installations[0].status, "disconnected");

  response = await request(fixture.base, `/api/v1/installations/${installationId}/reports`, { method: "POST", headers: { authorization: `Bearer ${reportToken}`, "content-type": "application/json" }, body: JSON.stringify({ version: "0.1.186" }) });
  assert.equal(response.status, 401);

  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(registration) });
  assert.equal(response.status, 400, "a consumed invitation cannot acknowledge a disconnected installation");

  response = await request(fixture.base, `/admin/clients/${clientId}/invites`, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf }) });
  const secondCode = (await response.json()).invite.code;
  const eraseId = "223e4567-e89b-42d3-a456-426614174000";
  const eraseToken = "c".repeat(64);
  response = await request(fixture.base, "/api/v1/installations/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: secondCode, installationId: eraseId, token: eraseToken, version: "1.0.0" }) });
  assert.equal(response.status, 200);
  await fixture.store.mutate((state) => state.events.push({ id: "account-history", type: "server.address_changed", at: nowForTest(), accountId: "account-id", connectionId: "connection-id", installationId: eraseId }));
  response = await request(fixture.base, `/api/v1/installations/${eraseId}`, { method: "DELETE", headers: { authorization: `Bearer ${eraseToken}` } });
  assert.equal(response.status, 200);
  assert.equal(fixture.store.snapshot().installations.some((item) => item.id === eraseId), false);
  assert.equal(fixture.store.snapshot().events.some((item) => item.installationId === eraseId && !item.accountId && !item.connectionId), false);
  assert.equal(fixture.store.snapshot().events.some((item) => item.id === "account-history"), true, "erasing passive registration history preserves account-linked history with the same installation identity");

  await fixture.store.mutate((state) => state.events.push({ id: "client-account-history", type: "installation.version_changed", at: nowForTest(), accountId: "account-id", connectionId: "connection-id", clientId, installationId }));
  response = await request(fixture.base, `/admin/clients/${clientId}/delete`, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf }) });
  assert.equal(response.status, 303);
  assert.equal(fixture.store.snapshot().events.some((item) => item.id === "client-account-history"), true, "deleting a legacy client preserves account-linked management history");
});

test("configuration is fail-closed", async () => {
  await assert.rejects(() => createRegistryServer({ adminUser: "owner", passwordHash: "x", sessionSecret: "short", views }), /at least 32/);
});

test("browser enhancement asset is served with the registry security policy", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));

  const response = await request(fixture.base, "/app.js");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/javascript/);
  assert.match(response.headers.get("content-security-policy"), /default-src 'self'/);
  assert.doesNotMatch(response.headers.get("content-security-policy"), /'unsafe-eval'/);
  assert.match(await response.text(), /data-policy-form/);
});

test("branding assets are public, typed, cacheable, and support HEAD", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));

  for (const [path, contentType] of [
    ["/favicon.ico", "image/x-icon"],
    ["/branding/favicon.svg", "image/svg+xml"],
    ["/branding/apple-touch-icon.png", "image/png"],
    ["/branding/icon-192.png", "image/png"],
    ["/branding/icon-512.png", "image/png"],
    ["/branding/social-preview.png", "image/png"],
    ["/site.webmanifest", "application/manifest+json"],
  ]) {
    const response = await request(fixture.base, path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), new RegExp(`^${contentType.replace("+", "\\+")}`), path);
    assert.match(response.headers.get("cache-control"), /^public, max-age=/, path);
    assert.ok((await response.arrayBuffer()).byteLength > 0, path);
  }

  const head = await request(fixture.base, "/branding/social-preview.png", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "image/png");
  assert.ok(Number(head.headers.get("content-length")) > 0);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test("public setup and security pages work without signing in and retain assistant links", async (t) => {
  const fx = await start();
  t.after(() => new Promise((resolve) => fx.server.close(resolve)));
  for (const [path, selector] of [
    ["/docs", 'a[href="/integrations#claude"]'],
    ["/security", 'a[href="/permissions"]'],
    ["/integrations", "details#claude"],
    ["/chatgpt", "details#claude"],
  ]) {
    const response = await request(fx.base, path);
    assert.equal(response.status, 200, path);
    assert.ok(new JSDOM(await response.text()).window.document.querySelector(selector), path);
  }
});

test("shared metadata uses generic previews and keeps private pages out of search", () => {
  const csrf = "a".repeat(64);
  const account = { id: "account", username: "private-user", displayName: "Private User", role: "member" };
  const publicDocument = new JSDOM(renderHome()).window.document;
  const privateHtml = renderDashboard({
    account,
    csrf,
    connections: [{ id: "server", serverIp: "203.0.113.44", label: "Private server label" }],
  });
  const privateDocument = new JSDOM(privateHtml).window.document;

  assert.equal(publicDocument.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute("href"), "/branding/favicon.svg?v=343");
  assert.equal(publicDocument.querySelector('link[rel="manifest"]')?.getAttribute("href"), "/site.webmanifest?v=343");
  assert.equal(publicDocument.querySelector('meta[property="og:image"]')?.getAttribute("content"), "https://panelavo.cloud/branding/social-preview.png?v=343");
  assert.equal(publicDocument.querySelector('meta[name="twitter:card"]')?.getAttribute("content"), "summary_large_image");
  assert.equal(publicDocument.querySelector('meta[name="theme-color"]')?.getAttribute("content"), "#fafaf7");
  assert.equal(publicDocument.querySelector('meta[name="robots"]'), null);
  assert.equal(privateDocument.querySelector('meta[name="robots"]')?.getAttribute("content"), "noindex,nofollow");
  assert.equal(privateDocument.querySelector('meta[property="og:title"]')?.getAttribute("content"), "Panelavo Cloud · Your servers. One clear view.");
  const previewMetadata = [...privateDocument.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]')].map((node) => node.getAttribute("content") || "").join(" ");
  assert.doesNotMatch(previewMetadata, /private-user|Private User|203\.0\.113\.44|Private server label/);
});

test("finished views load shared styles and protect dashboard forms with CSRF", () => {
  const csrf = "a".repeat(64);
  const account = { id: "account", username: "member", displayName: "Member", role: "member", createdAt: new Date(0).toISOString() };
  const pages = [
    renderHome(),
    renderPrivacy(),
    renderLogin({}),
    renderSignup({}),
    renderDashboard({ account, csrf, connections: [], summary: { servers: 0, active: 0 }, pendingOrigin: "https://panel.example" }),
    renderSwitchServer({ account, csrf, connections: [], currentOrigin: "https://panel.example" }),
    renderOwner({ account: { ...account, role: "owner" }, csrf, accounts: [], connections: [], installations: [], legacyClients: [] }),
    renderAccount({ account, csrf }),
  ];
  assert.ok(pages.every((page) => /href="\/styles\.css(?:\?[^"<>]*)?"/.test(page)));
  assert.ok(pages.every((page) => /src="\/app\.js(?:\?[^"<>]*)?" defer/.test(page)));
  assert.ok(pages.slice(4).every((page) => page.includes(`name="csrf" value="${csrf}"`)));
  assert.match(pages[4], /value="https:\/\/panel\.example"/);
  const dashboardDocument = new JSDOM(pages[4]).window.document;
  assert.equal(dashboardDocument.querySelector('nav a[href="/servers"]')?.textContent.trim(), "Servers");
  assert.ok(dashboardDocument.querySelector('nav a[href="/servers"] svg.icon'));
  assert.doesNotMatch(pages[4], />Switch server</);
  const ownerDocument = new JSDOM(pages[6]).window.document;
  assert.equal(ownerDocument.querySelector('nav a[href="/admin"]')?.textContent.trim(), "Administration");
  assert.ok(ownerDocument.querySelector('nav a[href="/admin"] svg.icon'));
  const connectionId = "123e4567-e89b-42d3-a456-426614174000";
  const dashboard = renderDashboard({ account, csrf, connections: [{ id: connectionId, origin: "https://panel.example", status: "active" }] });
  assert.match(dashboard, new RegExp(`href="https://panel\\.example/api/auth/panelavo/start\\?connection=${connectionId}" target="_blank" rel="noopener noreferrer"`));
  assert.match(dashboard, /Open in panel/);
  assert.match(dashboard, /Cloud SSH &amp; history/);
  const labeledDashboard = renderDashboard({ account, csrf, connections: [{ id: connectionId, origin: "https://panel.example", serverIp: "203.0.113.10", nickname: '<script>alert("x")</script>', status: "active" }] });
  const labeledDashboardDocument = new JSDOM(labeledDashboard).window.document;
  assert.equal(labeledDashboardDocument.querySelector(".server-identity h2")?.textContent, '<script>alert("x")</script>');
  assert.equal(labeledDashboardDocument.querySelector(".server-label")?.textContent, "203.0.113.10");
  assert.doesNotMatch(labeledDashboard, /<script>alert/);
  assert.doesNotMatch(labeledDashboard, /\/label"|Edit server label/, "names are set on the server, not here");
  const switcher = renderSwitchServer({
    account,
    csrf,
    currentOrigin: "https://panel.example",
    connections: [{ id: connectionId, origin: "https://panel.example", serverIp: "203.0.113.10", region: "Dhaka, Bangladesh", nickname: "Edge", status: "active", remoteUser: { username: "member" } }],
  });
  assert.match(switcher, /<h2>Edge<\/h2><span class="server-label">203\.0\.113\.10<\/span>/);
  assert.match(switcher, /Dhaka, Bangladesh/);
  assert.match(switcher, /Local account<\/dt><dd>member/);
  assert.match(switcher, /current/);
  assert.match(switcher, new RegExp(`href="https://panel\\.example/api/auth/panelavo/start\\?connection=${connectionId}" target="_blank" rel="noopener noreferrer"`));
  const unsafeSwitcher = renderSwitchServer({
    account,
    csrf,
    connections: [{ id: connectionId, origin: "https://name:do-not-render@panel.example", status: "active" }],
  });
  assert.doesNotMatch(unsafeSwitcher, /do-not-render/);
  assert.doesNotMatch(unsafeSwitcher, /Open in panel/);
  const workspace = renderFullServerWorkspace({
    account,
    csrf,
    connection: { id: connectionId, origin: "https://panel.example", serverIp: "203.0.113.10", nickname: "Edge", status: "active" },
    ssh: {
      available: true,
      sites: [{ domain: "example.com" }],
      authorizations: [{ id: "223e4567-e89b-42d3-a456-426614174000", domain: "example.com", unixUser: "site-user", status: "pending", approvalUrl: "https://panel.example/cloud-ssh/approve" }],
    },
  });
  assert.match(workspace, /Renew approval link/);
  assert.match(workspace, /action="\/servers\/123e4567-e89b-42d3-a456-426614174000\/ssh\/request"/);
  assert.match(workspace, /name="domain" value="example\.com"/);
  assert.match(workspace, /<h1>Edge<\/h1>/);
  assert.doesNotMatch(workspace, /\/label"/);
  const ownerMetadata = renderOwner({ account: { ...account, role: "owner" }, csrf, accounts: [], connections: [], installations: [{ id: connectionId, serverIp: "203.0.113.10", nickname: "<Owner>", status: "active" }], legacyClients: [] });
  const ownerMetadataDocument = new JSDOM(ownerMetadata).window.document;
  assert.equal(ownerMetadataDocument.querySelector("tbody strong")?.textContent, "203.0.113.10");
  assert.equal(ownerMetadataDocument.querySelector("tbody strong + span")?.textContent, "<Owner>");
  assert.doesNotMatch(ownerMetadata, /<Owner>/);
  const appModel = { account, csrf, grants: [{ id: connectionId, clientName: "<App>", capabilityRevision: 1 }], connections: [{ id: connectionId, origin: "https://panel.example", serverIp: "203.0.113.10", region: "Dhaka", status: "active" }], policies: [], accountSsh: [{ connectionId, active: true, connection: { id: connectionId, origin: "https://panel.example", serverIp: "203.0.113.10", region: "Dhaka" }, authorizations: [{ id: connectionId, unixUser: "site-user", status: "pending", approvalUrl: "https://panel.example/account-ssh/approve" }] }] };
  const chatgpt = renderChatgpt(appModel);
  const chatgptDocument = new JSDOM(chatgpt).window.document;
  const permissionDocument = new JSDOM(renderPermissions(appModel)).window.document;
  const sshDocument = new JSDOM(renderSshAccess(appModel)).window.document;
  const policyForm = (document, tool, serverId = "account", action = "") => Array.from(document.querySelectorAll("[data-policy-form]")).find((form) =>
    form.elements.namedItem("tool")?.value === tool
      && form.elements.namedItem("serverId")?.value === serverId
      && form.elements.namedItem("action")?.value === action
  );
  assert.match(permissionDocument.body.textContent, /Default app access/);
  assert.equal(policyForm(permissionDocument, "$read").elements.namedItem("mode").value, "allow");
  assert.equal(policyForm(permissionDocument, "$write").elements.namedItem("mode").value, "ask");
  const chatgptWithOverride = renderPermissions({ account, csrf, policies: [{ serverId: null, tool: "$read", action: null, mode: "block" }] });
  const overrideDocument = new JSDOM(chatgptWithOverride).window.document;
  assert.equal(policyForm(overrideDocument, "$read").elements.namedItem("mode").value, "block");
  assert.match(permissionDocument.body.textContent, /Server overrides/);
  assert.ok(permissionDocument.querySelector('select[name="tool"] optgroup[label="Server administration"]'));
  assert.equal(permissionDocument.querySelector('select[name="tool"] option[value="panelavo_manage_user"]')?.textContent, "Manage server user");
  assert.ok(permissionDocument.querySelector('nav a[href="/permissions"][aria-current="page"]'));
  assert.ok(chatgptDocument.querySelector('nav a[href="/chatgpt"][aria-current="page"] svg.icon'));
  assert.match(sshDocument.body.textContent, /Account SSH/);
  assert.match(chatgptDocument.body.textContent, /Reconnect this app/);
  assert.equal(permissionDocument.querySelector('input[name="administration"]')?.value, "1");
  assert.match(permissionDocument.body.textContent, /Renew administration consent/);
  assert.match(sshDocument.body.textContent, /site-user/);
  assert.match(sshDocument.body.textContent, /Review on server/);
  assert.doesNotMatch(chatgpt, /<App>/);
  const approval = renderAppApproval({ account, csrf, opaque: "a".repeat(32), approval: { tool: '<script>alert("x")</script>', action: "delete", server: { serverIp: "203.0.113.10", region: "Dhaka" } } });
  assert.match(approval, /&lt;script&gt;alert/);
  assert.doesNotMatch(approval, /<script>alert/);
});

test("server names are the servers' own nicknames: Cloud labels cannot be set and stay private", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const ownId = "123e4567-e89b-42d3-a456-426614174000";
  const otherId = "223e4567-e89b-42d3-a456-426614174000";
  const otherAccountId = "323e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => {
    state.accounts.push({ id: otherAccountId, username: "other", displayName: "Other", passwordHash: fixture.passwordHash, role: "member", sessionVersion: 0, createdAt: nowForTest() });
    state.connections.push(
      { id: ownId, accountId: state.accounts[0].id, origin: "https://own.example", installationId: ownId, serverIp: "203.0.113.10", nickname: "Server 1", status: "active" },
      { id: otherId, accountId: otherAccountId, origin: "https://other.example", installationId: otherId, serverIp: "203.0.113.11", nickname: "Private name", status: "active" },
    );
  });

  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  response = await request(fixture.base, `/servers/${ownId}/label`, {
    method: "POST",
    headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, label: "Renamed" }),
  });
  assert.notEqual(response.status, 303);
  assert.equal("label" in fixture.store.snapshot().connections.find((item) => item.id === ownId), false);

  response = await request(fixture.base, "/admin", { headers: { cookie } });
  const owner = await response.json();
  assert.equal(owner.installations.find((item) => item.id === ownId)?.nickname, "Server 1");
  assert.equal(owner.installations.find((item) => item.id === otherId)?.nickname ?? null, null, "owner metadata does not expose another account's server names");
  assert.equal(owner.connections.find((item) => item.id === otherId)?.nickname ?? null, null);
});

test("app policy forms require CSRF and can change only the signed-in account's servers", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  const otherId = "223e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => {
    state.connections.push({ id: serverId, accountId: state.accounts[0].id, origin: "https://panel.example", status: "active" });
    state.connections.push({ id: otherId, accountId: "323e4567-e89b-42d3-a456-426614174000", origin: "https://other.example", status: "active" });
  });
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  const save = (values) => request(fixture.base, "/chatgpt/access-policy", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) });
  assert.equal((await save({ csrf: "wrong", serverId, tool: "panelavo_manage_account", action: "update", mode: "block" })).status, 403);
  response = await save({ csrf, serverId, tool: "panelavo_manage_account", action: "update", mode: "block" });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), `/permissions?saved=1&focus=${policyControlId({ serverId, tool: "panelavo_manage_account", action: "update" })}`);
  assert.equal(fixture.store.snapshot().appPolicies[0].accountId, fixture.store.snapshot().accounts[0].id);
  assert.equal(fixture.store.snapshot().appPolicies[0].action, "update");
  assert.equal((await save({ csrf, serverId: otherId, tool: "$read", mode: "allow" })).status, 404);
  assert.equal(fixture.store.snapshot().appPolicies.length, 1);
  assert.equal((await save({ csrf: "wrong", serverId, tool: "panelavo_manage_account", action: "update", operation: "reset" })).status, 403);
  assert.equal((await request(fixture.base, "/chatgpt/access-policy", { method: "POST", headers: { cookie, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, serverId, tool: "panelavo_manage_account", action: "update", operation: "reset" }) })).status, 403);
  response = await save({ csrf, serverId: otherId, tool: "$read", operation: "reset" });
  assert.equal(response.status, 404);
  response = await save({ csrf, serverId, tool: "panelavo_manage_account", action: "update", operation: "reset" });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), `/permissions?saved=1&focus=${policyControlId({ serverId, tool: "panelavo_manage_account", action: "update" })}`);
  assert.equal(fixture.store.snapshot().appPolicies.length, 0);
  assert.equal(fixture.store.snapshot().appPolicyEvents.at(-1).type, "app.policy_reset");
  assert.equal(JSON.stringify(fixture.store.snapshot().appPolicyEvents).includes("password"), false);
});

test("server access forms turn AI apps off and on for the signed-in account's servers only", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  const otherId = "223e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => {
    state.connections.push({ id: serverId, accountId: state.accounts[0].id, origin: "https://panel.example", status: "active", encryptedCredentials: "encrypted" });
    state.connections.push({ id: otherId, accountId: "323e4567-e89b-42d3-a456-426614174000", origin: "https://other.example", status: "active" });
  });
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  const save = (values) => request(fixture.base, "/chatgpt/server-access", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) });
  const own = () => fixture.store.snapshot().connections.find((item) => item.id === serverId);
  assert.equal((await save({ csrf: "wrong", connectionId: serverId, aiAccess: "off" })).status, 403);
  assert.equal((await save({ csrf, connectionId: serverId, aiAccess: "maybe" })).status, 400);
  assert.equal((await save({ csrf, connectionId: otherId, aiAccess: "off" })).status, 404);
  assert.equal("aiAccess" in fixture.store.snapshot().connections.find((item) => item.id === otherId), false);
  response = await save({ csrf, connectionId: serverId, aiAccess: "off" });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/permissions?saved=1");
  assert.equal(own().aiAccess, false);
  assert.equal(fixture.store.snapshot().appPolicyEvents.at(-1).type, "app.server_disabled");
  response = await request(fixture.base, "/permissions", { headers: { cookie } });
  assert.match(await response.text(), /Hidden from AI apps/);
  assert.equal((await save({ csrf, connectionId: serverId, aiAccess: "on" })).status, 303);
  assert.equal("aiAccess" in own(), false);
  assert.equal(fixture.store.snapshot().appPolicyEvents.at(-1).type, "app.server_enabled");
});

test("app policy JSON saves return authoritative exact state without changing form security", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  const otherId = "223e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => {
    state.connections.push({ id: serverId, accountId: state.accounts[0].id, origin: "https://panel.example", status: "active" });
    state.connections.push({ id: otherId, accountId: "323e4567-e89b-42d3-a456-426614174000", origin: "https://other.example", status: "active" });
  });
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  const save = (values, { origin = "https://panelavo.cloud" } = {}) => request(fixture.base, "/chatgpt/access-policy", { method: "POST", headers: { cookie, origin, accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) });

  response = await save({ csrf: "wrong", serverId: "account", tool: "$write", mode: "block" });
  assert.equal(response.status, 403);
  response = await save({ csrf, serverId: "account", tool: "$write", mode: "block" }, { origin: "https://evil.example" });
  assert.equal(response.status, 403);

  response = await save({ csrf, serverId: "account", tool: "$write", mode: "block" });
  assert.equal(response.status, 200);
  let result = await response.json();
  assert.deepEqual({ ok: result.ok, operation: result.operation, focus: result.focus, serverId: result.scope.serverId, tool: result.tool, action: result.action, mode: result.setting.mode, exactOverride: result.setting.exactOverride, inherited: result.setting.inherited, overrideCount: result.overrideCount }, { ok: true, operation: "save", focus: policyControlId({ tool: "$write" }), serverId: null, tool: "$write", action: null, mode: "block", exactOverride: true, inherited: false, overrideCount: 1 });
  assert.equal(result.sourceLabel, "Custom · Blocked");

  response = await save({ csrf, serverId, tool: "panelavo_manage_user", action: "update", mode: "allow" });
  assert.equal(response.status, 200);
  result = await response.json();
  assert.equal(result.setting.mode, "allow");
  assert.equal(result.setting.source, "policy");
  assert.equal(result.setting.exactOverride, true);
  assert.equal(result.overrideCount, 1);
  assert.equal(result.focus, policyControlId({ serverId, tool: "panelavo_manage_user", action: "update" }));

  response = await save({ csrf, serverId, tool: "panelavo_manage_user", action: "update", operation: "reset" });
  assert.equal(response.status, 200);
  result = await response.json();
  assert.equal(result.operation, "reset");
  assert.deepEqual({ mode: result.setting.mode, exactOverride: result.setting.exactOverride, inherited: result.setting.inherited, parentMode: result.setting.parentMode, overrideCount: result.overrideCount }, { mode: "block", exactOverride: false, inherited: true, parentMode: null, overrideCount: 0 });

  response = await save({ csrf, serverId: "account", tool: "$ssh", mode: "allow" });
  assert.equal(response.status, 400);
  result = await response.json();
  assert.deepEqual(result, { ok: false, error: "SSH_RISK_ACKNOWLEDGEMENT_REQUIRED", message: "Confirm the SSH risk acknowledgement before permitting SSH." });
  assert.equal(fixture.store.snapshot().appPolicies.some((item) => item.tool === "$ssh"), false);
  response = await save({ csrf, serverId: "account", tool: "$ssh", mode: "allow", acknowledgeSshRisk: "1" });
  assert.equal(response.status, 200);
  result = await response.json();
  assert.equal(result.setting.mode, "allow");
  assert.equal(result.setting.exactOverride, true);

  response = await save({ csrf, serverId: otherId, tool: "$read", mode: "block" });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: "server_not_found", message: "This server is not available to your account." });
});

test("rendered permission forms persist account, server, action and SSH settings through redirect and reload", async (t) => {
  const fixture = await start({ accountSsh: { model: async ({ connectionId }) => ({ connectionId, active: true, authorizations: [] }) } });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => state.connections.push({ id: serverId, accountId: state.accounts[0].id, origin: "https://panel.example", status: "active", serverIp: "203.0.113.9", remoteUser: { username: "mukut" } }));
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];

  const page = async (path = "/permissions") => {
    const loaded = await request(fixture.base, path, { headers: { cookie } });
    assert.equal(loaded.status, 200);
    return new JSDOM(await loaded.text()).window.document;
  };
  const findPolicyForm = (document, { scope, tool, action = "", reset = false }) => [...document.querySelectorAll('form[action="/chatgpt/access-policy"]')].find((candidate) =>
    candidate.querySelector('[name="serverId"]')?.value === scope &&
    candidate.querySelector('[name="tool"]')?.value === tool &&
    (candidate.querySelector('[name="action"]')?.value ?? "") === action &&
    (!reset || Boolean(candidate.querySelector('[name="operation"][value="reset"]'))));
  const values = (formElement, submit = {}) => {
    const params = new URLSearchParams();
    for (const control of formElement.elements) {
      if (!control.name || control.disabled || ["submit", "button"].includes(control.type)) continue;
      if (["checkbox", "radio"].includes(control.type) && !control.checked) continue;
      params.append(control.name, control.value);
    }
    for (const [key, value] of Object.entries(submit)) params.set(key, value);
    return params;
  };
  const choose = (formElement, mode) => {
    for (const input of formElement.querySelectorAll('[name="mode"]')) input.checked = input.value === mode;
  };
  const post = (params) => request(fixture.base, "/chatgpt/access-policy", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: params });

  let document = await page();
  let policyForm = findPolicyForm(document, { scope: "account", tool: "$read" });
  assert.ok(policyForm, "the real account default form is rendered");
  choose(policyForm, "block");
  response = await post(values(policyForm));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), `/permissions?saved=1&focus=${policyControlId({ tool: "$read" })}`);
  document = await page(response.headers.get("location"));
  policyForm = findPolicyForm(document, { scope: "account", tool: "$read" });
  assert.equal(policyForm.querySelector('[name="mode"][value="block"]').checked, true);
  assert.match(document.body.textContent, /Permissions saved/);
  document = await page("/permissions");
  policyForm = findPolicyForm(document, { scope: "account", tool: "$read" });
  assert.equal(policyForm.querySelector('[name="mode"][value="block"]').checked, true, "a browser refresh keeps the saved selection");
  const reloadedStore = new RegistryStore(fixture.dataPath);
  const reloaded = await reloadedStore.load();
  const account = reloaded.accounts[0];
  const reloadedDocument = new JSDOM(renderPermissions({ account, csrf: policyForm.querySelector('[name="csrf"]').value, connections: reloaded.connections.filter((item) => item.accountId === account.id), policies: reloaded.appPolicies.filter((item) => item.accountId === account.id) })).window.document;
  const reloadedForm = findPolicyForm(reloadedDocument, { scope: "account", tool: "$read" });
  assert.equal(reloadedForm.querySelector('[name="mode"][value="block"]').checked, true, "a new RegistryStore load renders the persisted selection");

  policyForm = findPolicyForm(document, { scope: "account", tool: "panelavo_list_sites" });
  assert.ok(policyForm, "the real account-wide advanced feature form is rendered");
  choose(policyForm, "block");
  response = await post(values(policyForm));
  assert.equal(response.status, 303);
  document = await page(response.headers.get("location"));
  policyForm = findPolicyForm(document, { scope: "account", tool: "panelavo_list_sites" });
  assert.equal(policyForm.querySelector('[name="mode"][value="block"]').checked, true);

  policyForm = findPolicyForm(document, { scope: serverId, tool: "panelavo_list_sites" });
  assert.ok(policyForm, "the real per-server feature form is rendered");
  assert.equal(policyForm.querySelector('[name="mode"][value="block"]').checked, true, "the server initially shows its inherited account setting");
  choose(policyForm, "allow");
  response = await post(values(policyForm));
  assert.equal(response.status, 303);
  document = await page(response.headers.get("location"));
  policyForm = findPolicyForm(document, { scope: serverId, tool: "panelavo_list_sites" });
  assert.equal(policyForm.querySelector('[name="mode"][value="allow"]').checked, true);

  const addActionForm = [...document.querySelectorAll('form[action="/chatgpt/access-policy"]')].find((candidate) => candidate.querySelector('select[name="tool"]') && candidate.querySelector('[name="serverId"]')?.value === serverId);
  assert.ok(addActionForm, "the rendered operation override form is available");
  addActionForm.querySelector('select[name="tool"]').value = "panelavo_manage_user";
  addActionForm.querySelector('input[name="action"]').value = "update";
  choose(addActionForm, "allow");
  response = await post(values(addActionForm));
  assert.equal(response.status, 303);
  document = await page(response.headers.get("location"));
  policyForm = findPolicyForm(document, { scope: serverId, tool: "panelavo_manage_user", action: "update" });
  assert.ok(policyForm, "the exact action policy survives redirect and reload");
  assert.equal(policyForm.querySelector('[name="mode"][value="allow"]').checked, true);
  const resetForm = findPolicyForm(document, { scope: serverId, tool: "panelavo_manage_user", action: "update", reset: true });
  assert.ok(resetForm, "an exact saved action exposes an exact reset form");
  response = await post(values(resetForm, { operation: "reset" }));
  assert.equal(response.status, 303);
  document = await page(response.headers.get("location"));
  policyForm = findPolicyForm(document, { scope: serverId, tool: "panelavo_manage_user", action: "update" });
  assert.ok(policyForm, "the operation remains available after resetting its override");
  assert.equal(policyForm.querySelector('[name="mode"][value="ask"]').checked, true);
  assert.equal(findPolicyForm(document, { scope: serverId, tool: "panelavo_manage_user", action: "update", reset: true }), undefined, "the inherited operation has no reset control");
  assert.equal(fixture.store.snapshot().appPolicies.some((item) => item.serverId === serverId && item.tool === "panelavo_list_sites"), true, "reset keeps sibling server policies");

  policyForm = findPolicyForm(document, { scope: "account", tool: "$ssh" });
  choose(policyForm, "allow");
  response = await post(values(policyForm));
  assert.equal(response.status, 303);
  assert.match(response.headers.get("location"), /^\/permissions\?policy_error=/);
  assert.equal(fixture.store.snapshot().appPolicies.some((item) => !item.serverId && item.tool === "$ssh"), false, "a missing SSH acknowledgement saves nothing");
  document = await page(response.headers.get("location"));
  assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Confirm the SSH risk acknowledgement/);
  policyForm = findPolicyForm(document, { scope: "account", tool: "$ssh" });
  choose(policyForm, "allow");
  policyForm.querySelector('[name="acknowledgeSshRisk"]').checked = true;
  response = await post(values(policyForm));
  assert.equal(response.status, 303);
  document = await page(response.headers.get("location"));
  policyForm = findPolicyForm(document, { scope: "account", tool: "$ssh" });
  assert.equal(policyForm.querySelector('[name="mode"][value="allow"]').checked, true);
  assert.ok(fixture.store.snapshot().appPolicies.find((item) => !item.serverId && item.tool === "$ssh")?.sshRiskAcknowledgedAt);
});

test("Account SSH UI hooks stay account scoped and receive the live session version", async (t) => {
  const calls = [];
  const accountSsh = {
    model: async ({ account, connectionId }) => { calls.push(["model", account, connectionId]); return { authorizations: [] }; },
    request: async ({ account, connectionId, unixUser }) => { calls.push(["request", account, connectionId, unixUser]); },
    refresh: async () => {},
    revoke: async () => {},
  };
  const fixture = await start({ accountSsh });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => state.connections.push({ id: serverId, accountId: state.accounts[0].id, origin: "https://panel.example", status: "active", encryptedCredentials: "opaque" }));
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  response = await request(fixture.base, "/ssh", { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(calls[0][1].sessionVersion, 0);
  assert.equal("passwordHash" in calls[0][1], false);
  response = await request(fixture.base, "/chatgpt/ssh", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, connectionId: serverId, operation: "request", unixUser: "site-user" }) });
  assert.equal(response.status, 303);
  assert.equal(calls[1][0], "request");
  assert.equal(calls[1][1].sessionVersion, 0);
  assert.equal(calls[1][2], serverId);
  assert.equal(calls[1][3], "site-user");
});

test("account switcher preserves sign-in return, isolates servers, and searches safe public metadata", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));

  let response = await request(fixture.base, "/switch-server?server=https%3A%2F%2Falpha.example");
  assert.equal(response.status, 303);
  const anonymousNext = new URL(response.headers.get("location"), "https://panelavo.cloud").searchParams.get("next");
  assert.equal(anonymousNext, "/servers?server=https%3A%2F%2Falpha.example");

  response = await request(fixture.base, `/login?next=${encodeURIComponent(anonymousNext)}`);
  assert.equal((await response.json()).next, anonymousNext);
  response = await request(fixture.base, "/login?next=%2Fswitch-server%3Fserver%3Dhttps%253A%252F%252Falpha.example%26q%3DDHAKA%26untrusted%3Dsecret");
  assert.equal((await response.json()).next, "/servers?server=https%3A%2F%2Falpha.example&q=DHAKA", "only the bounded server search and server query survive sign-in");
  response = await request(fixture.base, "/login?next=%2Fswitch-server%3Fserver%3Dhttps%253A%252F%252Fsafe.example%2540evil.example");
  assert.equal((await response.json()).next, "/servers", "credential-bearing or userinfo origins are discarded");

  const next = "/servers?server=https%3A%2F%2Falpha.example";
  response = await request(fixture.base, "/signup", { method: "POST", ...form({ username: "switch.user", displayName: "Switcher", password: "switch-password-123", next }) });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), next);
  const memberCookie = response.headers.get("set-cookie").split(";", 1)[0];
  const member = fixture.store.snapshot().accounts.find((account) => account.username === "switch.user");
  const owner = fixture.store.snapshot().accounts.find((account) => account.username === "owner");
  await fixture.store.mutate((state) => {
    state.connections.push(
      { id: "123e4567-e89b-42d3-a456-426614174000", accountId: member.id, origin: "https://alpha.example", installationId: "223e4567-e89b-42d3-a456-426614174000", serverIp: "203.0.113.10", region: "Dhaka, Bangladesh", remoteUser: { id: "remote-alpha", username: "mukut", panelRole: "admin" }, status: "active" },
      { id: "323e4567-e89b-42d3-a456-426614174000", accountId: member.id, origin: "https://renew.example", installationId: "423e4567-e89b-42d3-a456-426614174000", serverIp: null, region: null, remoteUser: { id: "remote-renew", username: "renew-user", panelRole: "admin" }, status: "reauthorize" },
      { id: "523e4567-e89b-42d3-a456-426614174000", accountId: member.id, origin: "https://old.example", installationId: "623e4567-e89b-42d3-a456-426614174000", serverIp: "198.51.100.9", region: "Retired region", remoteUser: { id: "remote-old", username: "old-user" }, status: "disconnected" },
      { id: "723e4567-e89b-42d3-a456-426614174000", accountId: owner.id, origin: "https://owner-only.example", installationId: "823e4567-e89b-42d3-a456-426614174000", serverIp: "192.0.2.7", region: "Owner region", remoteUser: { id: "remote-owner", username: "owner-local" }, status: "active" },
    );
  });

  response = await request(fixture.base, "/switch-server?server=https%3A%2F%2Falpha.example", { headers: { cookie: memberCookie } });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/servers?server=https%3A%2F%2Falpha.example");
  response = await request(fixture.base, "/servers?server=https%3A%2F%2Falpha.example", { headers: { cookie: memberCookie } });
  let switcher = await response.json();
  assert.deepEqual(switcher.connections.map((connection) => connection.id), ["123e4567-e89b-42d3-a456-426614174000", "323e4567-e89b-42d3-a456-426614174000", "523e4567-e89b-42d3-a456-426614174000"]);
  assert.equal(switcher.pendingOrigin, "https://alpha.example");
  assert.equal(JSON.stringify(switcher).includes("owner-only.example"), false);
  assert.equal(JSON.stringify(switcher).includes("old.example"), true, "the unified Servers page retains disconnected history");

  for (const query of ["203.0.113.10", "DHAKA", "alpha.example", "MUKUT", "renew-user"]) {
    response = await request(fixture.base, `/servers?q=${encodeURIComponent(query)}`, { headers: { cookie: memberCookie } });
    assert.equal((await response.json()).connections.length, 1, `server search matches ${query}`);
  }
  response = await request(fixture.base, "/servers?q=Owner%20region", { headers: { cookie: memberCookie } });
  assert.equal((await response.json()).connections.length, 0, "search cannot disclose another account's matching server");

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const ownerCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie: ownerCookie } });
  switcher = await response.json();
  assert.deepEqual(switcher.connections.map((connection) => connection.id), ["723e4567-e89b-42d3-a456-426614174000"], "owner switcher uses only the owner's own authorization");
});

test("self-service accounts isolate servers while the owner receives metadata only", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));

  const signUp = async (username, displayName, password) => {
    const response = await request(fixture.base, "/signup", { method: "POST", ...form({ username, displayName, password }) });
    assert.equal(response.status, 303);
    return response.headers.get("set-cookie").split(";", 1)[0];
  };
  const alicePassword = "alice-password-123";
  const bobPassword = "bob-password-4567";
  const aliceCookie = await signUp("Alice.User", "Alice", alicePassword);
  const bobCookie = await signUp("bob@example.com", "Bob", bobPassword);
  const stateAfterSignup = fixture.store.snapshot();
  const alice = stateAfterSignup.accounts.find((account) => account.username === "alice.user");
  const bob = stateAfterSignup.accounts.find((account) => account.username === "bob@example.com");
  assert.equal(alice.role, "member");
  assert.equal(bob.role, "member");

  await fixture.store.mutate((state) => {
    state.connections.push(
      { id: "alice-server", accountId: alice.id, origin: "https://alice.example", installationId: "523e4567-e89b-42d3-a456-426614174000", serverIp: "8.8.8.8", region: "United States", version: "1.0.0", remoteUser: { id: "remote-a", username: "alice", panelRole: "admin", password: "must-not-leak" }, connectedAt: nowForTest(), lastCheckedAt: nowForTest(), status: "active", encryptedCredentials: { accessToken: "alice-secret", refreshToken: "alice-refresh" } },
      { id: "bob-server", accountId: bob.id, origin: "https://bob.example", installationId: "623e4567-e89b-42d3-a456-426614174000", serverIp: "1.1.1.1", region: "Australia", version: "1.0.0", remoteUser: { id: "remote-b", username: "bob", panelRole: "admin" }, connectedAt: nowForTest(), lastCheckedAt: nowForTest(), status: "active", encryptedCredentials: { accessToken: "bob-secret" } },
    );
    state.clients.push({ id: "323e4567-e89b-42d3-a456-426614174000", name: "Legacy client", reference: "LEG-1", contact: "", notes: "Preserve me", status: "active", createdAt: nowForTest(), updatedAt: nowForTest() });
    state.installations.push({ id: "423e4567-e89b-42d3-a456-426614174000", clientId: "323e4567-e89b-42d3-a456-426614174000", version: "0.1.1", tokenHash: "not-for-views", status: "active", registeredAt: nowForTest(), lastReportAt: nowForTest(), disconnectedAt: null, updatedAt: nowForTest(), serverIp: "9.9.9.9", region: null });
  });

  let response = await request(fixture.base, "/servers", { headers: { cookie: aliceCookie } });
  let dashboard = await response.json();
  assert.deepEqual(dashboard.connections.map((connection) => connection.id), ["alice-server"]);
  assert.equal(JSON.stringify(dashboard).includes("alice-secret"), false);
  assert.equal(JSON.stringify(dashboard).includes("bob-server"), false);
  assert.equal(dashboard.account.username, "alice.user");

  response = await request(fixture.base, "/servers?q=UNITED", { headers: { cookie: aliceCookie } });
  assert.equal((await response.json()).connections.length, 1, "server search matches regions without case sensitivity");
  response = await request(fixture.base, "/servers?q=Australia", { headers: { cookie: aliceCookie } });
  assert.equal((await response.json()).connections.length, 0, "server search cannot expose another account's matching server");

  response = await request(fixture.base, "/servers", { headers: { cookie: bobCookie } });
  const bobDashboard = await response.json();
  assert.deepEqual(bobDashboard.connections.map((connection) => connection.id), ["bob-server"]);
  response = await request(fixture.base, "/admin/clients", { method: "POST", headers: { cookie: bobCookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: bobDashboard.csrf, name: "Forbidden" }) });
  assert.equal(response.status, 403, "members cannot use preserved owner-only legacy administration");

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const ownerCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/admin", { headers: { cookie: ownerCookie } });
  const owner = await response.json();
  assert.equal(owner.connections.length, 2);
  assert.equal(owner.installations.length, 3, "owner metadata merges legacy registrations and account-linked servers");
  assert.ok(owner.installations.some((installation) => installation.origin === "https://alice.example"));
  assert.equal(owner.legacyClients.some((client) => client.name === "Legacy client"), true);
  assert.equal(owner.accounts.length, 3);
  const ownerJson = JSON.stringify(owner);
  assert.equal(ownerJson.includes("accessToken"), false);
  assert.equal(ownerJson.includes("refreshToken"), false);
  assert.equal(ownerJson.includes("passwordHash"), false);
  assert.equal(ownerJson.includes("must-not-leak"), false);

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "ALICE.USER", password: alicePassword }) });
  assert.equal(response.status, 303, "username login is case-normalized");
  const secondAliceCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/account", { headers: { cookie: aliceCookie } });
  const accountPage = await response.json();
  response = await request(fixture.base, "/account", { method: "POST", headers: { cookie: aliceCookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: accountPage.csrf, currentPassword: alicePassword, newPassword: "new-alice-password-789" }) });
  assert.equal(response.status, 303);
  assert.match(response.headers.get("set-cookie"), /SameSite=Lax/);
  response = await request(fixture.base, "/servers", { headers: { cookie: secondAliceCookie } });
  assert.equal(response.status, 303, "password changes revoke other sessions through the live account version");
  assert.equal(response.headers.get("location"), "/login?next=%2Fservers");
});

test("account details can be renamed without changing identity, sessions, password, or linked records", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const connectionId = "123e4567-e89b-42d3-a456-426614174000";
  const grantId = "223e4567-e89b-42d3-a456-426614174000";
  const authorizationId = "323e4567-e89b-42d3-a456-426614174000";
  await fixture.store.mutate((state) => {
    const owner = state.accounts[0];
    state.accounts.push({ id: "other-account", username: "reserved", displayName: "Reserved", passwordHash: fixture.passwordHash, role: "member", sessionVersion: 0, createdAt: nowForTest() });
    state.connections.push({ id: connectionId, accountId: owner.id, origin: "https://panel.example", status: "active", encryptedCredentials: "opaque" });
    state.pluginGrants.push({ id: grantId, accountId: owner.id, clientId: "client", sessionVersion: owner.sessionVersion, capabilityRevision: 2 });
    state.accountSshAuthorizations.push({ id: authorizationId, accountId: owner.id, connectionId, unixUser: "root", uid: 0, status: "approved", encryptedPrivateKey: "opaque" });
  });

  const login = async (username = "owner") => request(fixture.base, "/login", { method: "POST", ...form({ username, password: "correct horse battery staple" }) });
  let response = await login();
  const firstCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await login();
  const secondCookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/account", { headers: { cookie: firstCookie } });
  const page = await response.json();

  response = await request(fixture.base, "/account/profile", { method: "POST", headers: { cookie: firstCookie, ...form({}).headers }, body: new URLSearchParams({ csrf: page.csrf, username: "reserved", displayName: "Mukut" }) });
  assert.equal(response.status, 409, "username uniqueness remains enforced");

  const before = structuredClone(fixture.store.snapshot());
  response = await request(fixture.base, "/account/profile", { method: "POST", headers: { cookie: firstCookie, ...form({}).headers }, body: new URLSearchParams({ csrf: page.csrf, username: "MUKUT", displayName: "Mukut" }) });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/account?profile=1");
  const after = fixture.store.snapshot();
  const oldAccount = before.accounts.find((item) => item.id === page.account.id);
  const renamed = after.accounts.find((item) => item.id === page.account.id);
  assert.equal(renamed.username, "mukut");
  assert.equal(renamed.displayName, "Mukut");
  for (const field of ["id", "role", "passwordHash", "sessionVersion", "createdAt"]) assert.equal(renamed[field], oldAccount[field]);
  assert.deepEqual(after.connections, before.connections);
  assert.deepEqual(after.pluginGrants, before.pluginGrants);
  assert.deepEqual(after.accountSshAuthorizations, before.accountSshAuthorizations);

  response = await request(fixture.base, "/servers", { headers: { cookie: secondCookie } });
  assert.equal(response.status, 200, "existing sessions remain valid");
  assert.equal((await response.json()).account.username, "mukut");
  assert.equal((await login("owner")).status, 401);
  assert.equal((await login("mukut")).status, 303);

  await fixture.store.mutate((state) => {
    state.accounts.find((item) => item.id === "other-account").username = "owner";
  });

  const restartedStore = new RegistryStore(fixture.dataPath);
  const restartedServer = await createRegistryServer({
    origin: "https://panelavo.cloud",
    adminUser: "owner",
    passwordHash: fixture.passwordHash,
    sessionSecret: "a-test-secret-that-is-at-least-32-characters",
    dataPath: fixture.dataPath,
    store: restartedStore,
    views,
    lookupRegion: () => null,
  });
  await new Promise((resolve) => restartedServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => restartedServer.close(resolve));
  const owners = restartedStore.snapshot().accounts.filter((item) => item.role === "owner");
  assert.equal(owners.length, 1, "bootstrap does not recreate the configured owner after a persisted rename");
  assert.equal(owners[0].id, oldAccount.id);
  assert.equal(owners[0].username, "mukut");
  const persistedMember = restartedStore.snapshot().accounts.find((item) => item.id === "other-account");
  assert.equal(persistedMember.username, "owner", "a member may later use the obsolete configured bootstrap name");
  assert.equal(persistedMember.role, "member");
  assert.equal(persistedMember.passwordHash, fixture.passwordHash);
});

test("cloud management receives only an authenticated live account and its session CSRF", async (t) => {
  const calls = [];
  const cloudManagement = {
    async handle(_req, res, url, account, sessionCsrf) {
      calls.push({ path: url.pathname, account, sessionCsrf });
      res.writeHead(204).end();
      return true;
    },
  };
  const fixture = await start({ cloudManagement });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));

  let response = await request(fixture.base, "/servers/connect", { method: "POST", ...form({ csrf: "untrusted" }) });
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers/connect", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: "handled-by-cloud" }) });
  assert.equal(response.status, 204);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].account.username, "owner");
  assert.equal("passwordHash" in calls[0].account, false);
  assert.match(calls[0].sessionCsrf, /^[0-9a-f]{64}$/);
});

test("client and version history is not silently truncated", async (t) => {
  const fixture = await start();
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  await fixture.store.mutate((state) => {
    state.events = Array.from({ length: 5001 }, (_, index) => ({ id: `event-${index}`, type: "installation.version_changed", at: new Date(index).toISOString() }));
  });
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  const csrf = (await response.json()).csrf;
  response = await request(fixture.base, "/admin/clients", { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, name: "History client" }) });
  assert.equal(response.status, 303);
  assert.equal(fixture.store.snapshot().events.length, 5002);
  assert.equal(fixture.store.snapshot().events[0].id, "event-0");
});

function nowForTest() {
  return "2026-10-22T00:00:00.000Z";
}

test("legacy registry files gain account collections without losing client history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-legacy-registry-"));
  const dataPath = join(directory, "registry.json");
  const legacy = {
    schemaVersion: 1,
    clients: [{ id: "legacy-client", name: "Preserved client" }],
    installations: [{ id: "legacy-installation", clientId: "legacy-client", version: "0.1.0" }],
    invites: [],
    events: [{ id: "legacy-event", type: "installation.registered" }],
  };
  await writeFile(dataPath, JSON.stringify(legacy), "utf8");
  const store = new RegistryStore(dataPath);
  const loaded = await store.load();
  assert.equal(loaded.clients[0].name, "Preserved client");
  assert.equal(loaded.installations[0].version, "0.1.0");
  assert.deepEqual(loaded.accounts, []);
  assert.deepEqual(loaded.connections, []);
  assert.deepEqual(loaded.pendingConnections, []);
  assert.deepEqual(loaded.ssoCodes, []);
  assert.deepEqual(loaded.appPolicies, []);
  assert.deepEqual(loaded.appApprovals, []);
  assert.deepEqual(loaded.appPolicyEvents, []);
  assert.deepEqual(loaded.accountSshAuthorizations, []);
  const persisted = JSON.parse(await readFile(dataPath, "utf8"));
  assert.equal(persisted.events[0].id, "legacy-event");
  assert.deepEqual(persisted.accounts, []);
  assert.deepEqual(persisted.ssoCodes, []);
  assert.deepEqual(persisted.appPolicies, []);
  assert.deepEqual(persisted.accountSshAuthorizations, []);
});

test("adding a server without MFA leads through setup and back to the typed address", async (t) => {
  const registryViews = await import("./views.mjs");
  const fixture = await start({ requireRecentAuth: true, views: registryViews });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const password = "correct horse battery staple";
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password }) });
  let cookie = response.headers.get("set-cookie").split(";", 1)[0];
  const page = async (path) => (await request(fixture.base, path, { headers: { cookie } })).text();
  const post = async (path, values) => request(fixture.base, path, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...values }) });
  let html = await page("/servers");
  let csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  assert.match(html, /needs a passkey or authenticator app first/);

  const server = "https://panel.example.com";
  response = await post("/servers/connect", { origin: `${server}/` });
  const next = `/servers?server=${encodeURIComponent(server)}`;
  const back = `/account?next=${encodeURIComponent(next)}`;
  assert.equal(response.headers.get("location"), back);
  html = await page(back);
  assert.match(html, /Protect your account to continue/);
  assert.doesNotMatch(html, /mfaCode/, "no code is requested before there is one");
  assert.ok(html.indexOf("Set up authenticator app") < html.indexOf("Save profile"), "the next step comes first");

  response = await post("/account/mfa", { operation: "start", currentPassword: password, next });
  assert.equal(response.headers.get("location"), `/account?mfa=setup&next=${encodeURIComponent(next)}`);
  html = await page(response.headers.get("location"));
  const secret = html.match(/<code>([A-Z2-7]+)<\/code>/)[1];
  const right = totp(secret);
  response = await post("/account/mfa", { operation: "confirm", currentPassword: password, mfaCode: right === "000000" ? "111111" : "000000", next });
  html = await response.text();
  assert.equal(response.status, 401);
  assert.ok(html.includes(secret), "a mistyped code keeps the same setup key");
  assert.ok(html.includes(`name="next" value="${next}"`));

  response = await post("/account/mfa", { operation: "confirm", currentPassword: password, mfaCode: totp(secret), next });
  html = await response.text();
  assert.equal(response.status, 200);
  assert.ok(html.includes(`href="${next}"`));
  cookie = response.headers.get("set-cookie").split(";", 1)[0];
  html = await page(next);
  csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  assert.ok(html.includes(`value="${server}"`), "the address is filled in again");

  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password, mfaCode: totp(secret) }) });
  assert.equal(response.status, 303);

  html = registryViews.renderConfirm({ account: { username: "owner", mfaEnabled: true }, csrf, next });
  assert.equal(html.match(/action="\/confirm"/g).length, 1);
  assert.doesNotMatch(html, /data-passkey/, "no passkey button without a passkey");
  response = await post("/confirm", { currentPassword: password, mfaCode: totp(secret), next });
  assert.equal(response.headers.get("location"), next);
  const confirmedCookie = response.headers.get("set-cookie").split(";", 1)[0];
  const confirmedPage = await (await request(fixture.base, next, { headers: { cookie: confirmedCookie } })).text();
  assert.equal(confirmedPage.match(/name="csrf" value="([^"]+)"/)[1], csrf, "forms already open in other tabs keep working after an identity check");
  response = await post("/account/reauthenticate", { currentPassword: password, mfaCode: totp(secret), server });
  assert.equal(response.headers.get("location"), next, "forms from before the confirm page still return");
  response = await post("/confirm", { currentPassword: password, mfaCode: totp(secret), next: "https://evil.example/" });
  assert.equal(response.headers.get("location"), "/servers", "a foreign address is ignored");
  response = await post("/confirm", { currentPassword: password, mfaCode: "000000", next });
  assert.equal(response.status, 401);
  assert.match(await response.text(), /The password or code is not correct/);
});

test("ordinary signup offers optional setup, sign-in opens Servers, and explicit destinations win", async (t) => {
  const fx = await start();
  t.after(() => new Promise((resolve) => fx.server.close(resolve)));
  const user = { username: "casey", displayName: "Casey", password: "a secure test password" };
  const signup = await request(fx.base, "/signup", { method: "POST", ...form(user) });
  assert.equal(signup.headers.get("location"), "/setup");
  const cookie = signup.headers.get("set-cookie").split(";", 1)[0];
  const get = (path) => request(fx.base, path, { headers: { cookie } });
  for (let step = 1; step <= 4; step++) {
    const document = new JSDOM(await (await get("/setup?step=" + step)).text()).window.document;
    assert.ok(document.querySelector('a[href="/servers"].button'));
    assert.equal(document.querySelector('[aria-current="step"]').getAttribute("href"), "/setup?step=" + step);
    assert.match(document.querySelector(".setup-actions").textContent, /Skip this step/);
  }
  assert.equal((await get("/dashboard")).headers.get("location"), "/servers");
  const dashboard = renderDashboard(await (await get("/servers")).json());
  assert.match(dashboard, /Add your first server/);
  assert.doesNotMatch(dashboard, /href="\/admin"/);
  assert.equal((await get("/admin")).status, 403);
  assert.equal((await get("/dashboard?q=stage")).headers.get("location"), "/servers?q=stage");
  for (const next of ["", "/permissions", "/servers", "/ssh", "/activity"]) {
    const response = await request(fx.base, "/login", { method: "POST", ...form({ ...user, next }) });
    assert.equal(response.headers.get("location"), next || "/servers");
  }
});

test("activity isolates accounts and filters before pagination", async (t) => {
  const fx = await start();
  t.after(() => new Promise((resolve) => fx.server.close(resolve)));
  const login = await request(fx.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = login.headers.get("set-cookie").split(";", 1)[0];
  const server = "123e4567-e89b-42d3-a456-426614174001";
  await fx.store.mutate(state => {
    const accountId = state.accounts[0].id;
    state.connections.push({ id: server, accountId, nickname: "Staging", status: "disconnected" });
    const at = "2026-01-01T02:00:00.000Z";
    state.events.push(
      { accountId, type: "site.restarted", connectionId: server, domain: "first.example", at },
      { accountId: "other", type: "site.restarted", connectionId: server, domain: "private.example", at },
      { accountId, type: "site.restarted", connectionId: "foreign", domain: "foreign.example", at });
    for (let i = 0; i < 31; i++) state.appPolicyEvents.push({ type: "app.policy_changed", accountId, at: "2026-02-01T02:00:00.000Z" });
    state.appPolicyEvents.push({ type: "app.server_disabled", accountId, serverId: server, at: "2026-03-01T02:00:00.000Z" });
  });
  const page = async (path) => {
    const res = await request(fx.base, path, { headers: { cookie } });
    assert.equal(res.status, 200);
    return new JSDOM(await res.text()).window.document;
  };
  const all = await page("/activity");
  assert.match(all.querySelector(".cloud-events li").textContent, /Server turned off/);
  assert.equal(all.querySelectorAll(".cloud-events li").length, 30);
  const second = await page(all.querySelector('a[href*="page=2"]').getAttribute("href"));
  assert.equal(second.querySelectorAll(".cloud-events li").length, 3);
  assert.doesNotMatch(second.body.textContent, /private.example|foreign.example/);
  const filtered = await page("/activity?category=deploy&server=" + server);
  assert.equal(filtered.querySelectorAll(".cloud-events li").length, 1);
  assert.match(filtered.body.textContent, /first.example/);
  assert.match(filtered.body.textContent, /Staging.*disconnected/);
  assert.match((await page("/activity?server=foreign")).body.textContent, /No matching events/);
  assert.doesNotMatch((await page("/activity?server=account")).body.textContent, /Server turned off/);
});

test("activity shows each server's synced website log with type, website, result and text filters", async (t) => {
  const { createActivityStore } = await import("./activity-store.mjs");
  const directory = await mkdtemp(join(tmpdir(), "panelavo-activity-"));
  const activity = createActivityStore(directory);
  const fx = await start({ activity });
  t.after(() => new Promise((resolve) => fx.server.close(resolve)));
  const login = await request(fx.base, "/login", { method: "POST", ...form({ username: "owner", password: "correct horse battery staple" }) });
  const cookie = login.headers.get("set-cookie").split(";", 1)[0];
  const server = "123e4567-e89b-42d3-a456-426614174002";
  const foreign = "123e4567-e89b-42d3-a456-426614174003";
  await fx.store.mutate((state) => {
    state.connections.push({ id: server, accountId: state.accounts[0].id, nickname: "Production", status: "active" });
    state.connections.push({ id: foreign, accountId: "someone-else", nickname: "Theirs", status: "active" });
  });
  const entry = (seq, fields) => ({ id: "e" + seq, seq, at: `2026-12-17T10:0${seq}:00.000Z`, action: "x", actor: "mukut", channel: "browser", result: "success", site: "shop.example", ...fields });
  await activity.append(server, [
    entry(1, { kind: "files", summary: "Uploaded /htdocs/logo.png" }),
    entry(2, { kind: "domains", summary: "Added domain www.shop.example" }),
    entry(3, { kind: "ssl", summary: "Requested SSL for shop.example", result: "failure", error: "DNS does not point here" }),
    entry(4, { kind: "terminal", summary: "Ran a command", command: "npm run build <script>", channel: "ai", site: "blog.example" }),
    entry(5, { kind: "unknown", summary: "dropped" }),
  ].map((item) => item), 5);
  await activity.append(foreign, [entry(1, { kind: "files", summary: "Deleted secret-of-another-account" })], 1);
  const page = async (path) => {
    const res = await request(fx.base, path, { headers: { cookie } });
    assert.equal(res.status, 200);
    return new JSDOM(await res.text()).window.document;
  };
  const all = await page("/activity");
  const text = all.body.textContent;
  assert.match(text, /Uploaded \/htdocs\/logo.png/);
  assert.match(text, /Added domain www.shop.example/);
  assert.doesNotMatch(text, /secret-of-another-account|dropped/);
  assert.equal(all.querySelector(".event-command").textContent, "npm run build <script>");
  assert.equal(all.querySelectorAll(".event-command script").length, 0);
  assert.match(all.querySelector(".event-failed").textContent, /Failed[\s\S]*DNS does not point here/);
  assert.deepEqual([...all.querySelectorAll('select[name="site"] option')].map((item) => item.value), ["", "blog.example", "shop.example"]);
  const count = async (path) => (await page(path)).querySelectorAll(".cloud-events li").length;
  assert.equal(await count("/activity?category=ssl"), 1);
  assert.equal(await count("/activity?site=blog.example"), 1);
  assert.equal(await count("/activity?result=failure"), 1);
  assert.equal(await count("/activity?via=ai"), 1);
  assert.equal(await count("/activity?q=LOGO"), 1);
  assert.equal(await count("/activity?q=npm%20run"), 1);
  assert.equal(await count("/activity?server=" + foreign), 0);
  const ssl = await page("/activity?category=ssl");
  assert.match(ssl.querySelector(".event-count").textContent, /1 matching event/);
  assert.equal(ssl.querySelector('.filter-chip[aria-current="true"]').textContent, "SSL");
  assert.equal(await activity.cursor(server), 5);
});

test("sign-in asks for the code on a second page once per browser, and a server can vouch for a password reset", async (t) => {
  const redeemed = [];
  const registryViews = await import("./views.mjs");
  const fixture = await start({ requireRecentAuth: true, views: registryViews, redeemPasswordReset: async (origin, username, code) => { redeemed.push({ origin, username, code }); return code === "c".repeat(64); } });
  t.after(() => new Promise((resolve) => fixture.server.close(resolve)));
  const password = "correct horse battery staple";
  const cookieOf = (response, name) => response.headers.getSetCookie().map((item) => item.split(";", 1)[0]).find((item) => item.startsWith(`${name}=`));
  let response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password }) });
  let cookie = cookieOf(response, "__Host-registry_session");
  const post = async (path, values) => request(fixture.base, path, { method: "POST", headers: { cookie, origin: "https://panelavo.cloud", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...values }) });
  let csrf = (await (await request(fixture.base, "/servers", { headers: { cookie } })).text()).match(/name="csrf" value="([^"]+)"/)[1];
  await post("/account/mfa", { operation: "start", currentPassword: password });
  const secret = (await (await request(fixture.base, "/account?mfa=setup", { headers: { cookie } })).text()).match(/<code>([A-Z2-7]+)<\/code>/)[1];
  response = await post("/account/mfa", { operation: "confirm", currentPassword: password, mfaCode: totp(secret) });
  assert.equal(response.status, 200);

  // The sign-in page asks only for the password; the code comes on its own page.
  const loginPage = await (await request(fixture.base, "/login")).text();
  assert.doesNotMatch(loginPage, /mfaCode/);
  assert.match(loginPage, /href="\/forgot-password"/);
  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password, next: "/servers" }) });
  assert.equal(response.headers.get("location"), "/login/verify?next=%2Fservers");
  assert.equal(cookieOf(response, "__Host-registry_session"), undefined, "no session before the second step");
  const step = cookieOf(response, "__Host-registry_signin");
  let html = await (await request(fixture.base, "/login/verify?next=%2Fservers", { headers: { cookie: step } })).text();
  assert.match(html, /Trust this browser/);
  response = await request(fixture.base, "/login/verify", { method: "POST", headers: { ...form({}).headers, cookie: step }, body: new URLSearchParams({ next: "/servers", mfaCode: "000000" === totp(secret) ? "111111" : "000000", remember: "1" }) });
  assert.equal(response.status, 401);
  response = await request(fixture.base, "/login/verify", { method: "POST", headers: { ...form({}).headers, cookie: step }, body: new URLSearchParams({ next: "/servers", mfaCode: totp(secret), remember: "1" }) });
  assert.equal(response.headers.get("location"), "/servers");
  cookie = cookieOf(response, "__Host-registry_session");
  const trusted = cookieOf(response, "__Host-registry_trusted");
  assert.ok(trusted);
  response = await request(fixture.base, "/login/verify", { headers: { cookie: "__Host-registry_signin=forged.value" } });
  assert.match(response.headers.get("location"), /^\/login\?next=.*expired=1$/);

  // Adding a server needs no further code in a session that passed the second step.
  csrf = (await (await request(fixture.base, "/servers", { headers: { cookie } })).text()).match(/name="csrf" value="([^"]+)"/)[1];
  response = await post("/servers/connect", { origin: "https://panel.example.com/" });
  assert.doesNotMatch(String(response.headers.get("location")), /^\/(confirm|account)/);

  // The trusted browser signs in with the password alone; another browser does not.
  response = await request(fixture.base, "/login", { method: "POST", headers: { ...form({}).headers, cookie: trusted }, body: new URLSearchParams({ username: "owner", password, next: "/servers" }) });
  assert.equal(response.headers.get("location"), "/servers");
  assert.ok(cookieOf(response, "__Host-registry_session"));
  response = await request(fixture.base, "/login", { method: "POST", ...form({ username: "owner", password }) });
  assert.match(response.headers.get("location"), /^\/login\/verify/);

  // Password reset: the link is checked only by a server connected to that account.
  const owner = fixture.store.snapshot().accounts[0];
  await fixture.store.mutate((state) => { state.connections.push({ id: "723e4567-e89b-42d3-a456-426614174000", accountId: owner.id, origin: "https://panel.example.net", status: "active", installationId: "823e4567-e89b-42d3-a456-426614174000" }); });
  const link = `server=${encodeURIComponent("https://panel.example.net")}&user=owner&code=${"c".repeat(64)}`;
  html = await (await request(fixture.base, `/reset-password?${link}`)).text();
  assert.match(html, /panel\.example\.net/);
  assert.equal(redeemed.length, 0, "opening the link uses nothing");
  const reset = (values) => request(fixture.base, "/reset-password", { method: "POST", ...form({ server: "https://panel.example.net", user: "owner", code: "c".repeat(64), password: "a brand new password", passwordAgain: "a brand new password", ...values }) });
  response = await reset({ server: "https://elsewhere.example" });
  assert.equal(response.status, 400);
  assert.equal(redeemed.length, 0, "a server not connected to the account is never asked");
  response = await reset({ code: "d".repeat(64) });
  assert.equal(response.status, 400);
  response = await reset({});
  assert.equal(response.headers.get("location"), "/login?reset=1");
  assert.deepEqual(redeemed.at(-1), { origin: "https://panel.example.net", username: "owner", code: "c".repeat(64) });
  response = await request(fixture.base, "/servers", { headers: { cookie } });
  assert.notEqual(response.status, 200, "old sessions end");
  response = await request(fixture.base, "/login", { method: "POST", headers: { ...form({}).headers, cookie: trusted }, body: new URLSearchParams({ username: "owner", password: "a brand new password" }) });
  assert.match(response.headers.get("location"), /^\/login\/verify/, "after a reset every browser gives a code once more");
});
