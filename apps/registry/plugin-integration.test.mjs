import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { RegistryStore } from "./store.mjs";
import { createRegistryServer, hashPassword } from "./server.mjs";

const ORIGIN = "https://panelavo.cloud";
const RESOURCE = `${ORIGIN}/mcp`;
const CALLBACK = "https://chatgpt.example/oauth/callback";
const PASSWORD = "correct horse battery staple";
const VERIFIER = "v".repeat(43);

const views = {
  renderHome: () => "home",
  renderPrivacy: () => "privacy",
  renderLogin: (model) => JSON.stringify(model),
  renderSignup: (model) => JSON.stringify(model),
  renderDashboard: (model) => JSON.stringify(model),
  renderSwitchServer: (model) => JSON.stringify(model),
  renderOwner: (model) => JSON.stringify(model),
  renderAccount: (model) => JSON.stringify(model),
};

const form = (values, cookie) => ({
  headers: {
    origin: ORIGIN,
    "content-type": "application/x-www-form-urlencoded",
    ...(cookie ? { cookie } : {}),
  },
  body: new URLSearchParams(values),
});

function hidden(html, name) {
  const match = html.match(new RegExp(`<input[^>]+name="${name}"[^>]+value="([^"]*)"`));
  assert.ok(match, `missing ${name} field`);
  return match[1].replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-plugin-integration-"));
  const dataPath = join(directory, "registry.json");
  const store = new RegistryStore(dataPath);
  const remoteCalls = [];
  const cloudManagement = {
    async handle() { return false; },
    async withAccountClient(accountId, connectionId, work) {
      const connection = store.snapshot().connections.find((row) => row.id === connectionId && row.accountId === accountId);
      if (!connection) throw new Error("cross-account remote access");
      return work({
        async listTools() {
          return { tools: [
            { name: "panelavo_whoami", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
            { name: "panelavo_list_sites", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          ] };
        },
        async callTool(request) {
          remoteCalls.push({ accountId, connectionId, name: request.name, arguments: request.arguments });
          if (request.name === "panelavo_whoami") return {
            structuredContent: {
              id: connection.remoteUser.id,
              username: connection.remoteUser.username,
              role: "Admin",
              capabilities: { readWebsites: true, manageWebsites: true, createWebsites: false, hostWebsiteRepairs: false },
            },
          };
          return { content: [{ type: "text", text: "read" }], structuredContent: { sites: [{ id: "1", domain: "example.com" }] } };
        },
      });
    },
  };
  const passwordHash = await hashPassword(PASSWORD, Buffer.alloc(16, 7));
  const server = await createRegistryServer({
    origin: ORIGIN,
    adminUser: "owner",
    passwordHash,
    sessionSecret: "a-test-secret-that-is-at-least-32-characters",
    dataPath,
    store,
    views,
    lookupRegion: async () => null,
    cloudManagement,
    requireRecentAuth: false,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = store.snapshot().accounts.find((row) => row.username === "owner");
  const otherAccountId = randomUUID();
  const ownServerId = randomUUID();
  const otherServerId = randomUUID();
  await store.mutate((state) => {
    state.accounts.push({ id: otherAccountId, username: "other", displayName: "Other", passwordHash, role: "member", sessionVersion: 0, createdAt: new Date().toISOString() });
    state.connections.push(
      { id: ownServerId, accountId: owner.id, status: "active", encryptedCredentials: "test-only", serverIp: "91.108.104.57", region: "Mumbai", label: "Main", origin: "https://first.example", remoteUser: { id: "local-owner", username: "mukut", panelRole: "admin" } },
      { id: otherServerId, accountId: otherAccountId, status: "active", encryptedCredentials: "test-only", serverIp: "203.0.113.9", region: "Other", origin: "https://other.example", remoteUser: { id: "local-other", username: "other-local", panelRole: "admin" } },
    );
  });
  return { directory, server, base, store, remoteCalls, owner, ownServerId, otherServerId };
}

async function authorize(fx) {
  let response = await fetch(`${fx.base}/plugin/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Integration client", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", scope: "panelavo:access" }),
  });
  assert.equal(response.status, 201);
  const registration = await response.json();
  const challenge = createHash("sha256").update(VERIFIER).digest("base64url");
  const authorize = new URL(`${fx.base}/plugin/oauth/authorize`);
  for (const [key, value] of Object.entries({ client_id: registration.client_id, redirect_uri: CALLBACK, response_type: "code", scope: "panelavo:access", state: "integration-state", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE })) authorize.searchParams.set(key, value);

  response = await fetch(authorize, { redirect: "manual" });
  assert.equal(response.status, 303);
  const login = new URL(response.headers.get("location"), fx.base);
  assert.equal(login.pathname, "/login");
  const next = login.searchParams.get("next");
  assert.match(next, /^\/plugin\/oauth\/authorize\?request=preq_/);

  response = await fetch(`${fx.base}/login`, { method: "POST", redirect: "manual", ...form({ username: "owner", password: PASSWORD, next }) });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), next);
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];

  response = await fetch(new URL(next, fx.base), { headers: { cookie }, redirect: "manual" });
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-security-policy"),
    "default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self' https://chatgpt.example; frame-ancestors 'none'; base-uri 'none'",
  );
  const consent = await response.text();
  const request = hidden(consent, "request");
  const csrf = hidden(consent, "csrf");
  response = await fetch(`${fx.base}/plugin/oauth/authorize`, { method: "POST", redirect: "manual", ...form({ request, csrf, decision: "approve" }, cookie) });
  assert.equal(response.status, 303);
  const callback = new URL(response.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, CALLBACK);
  assert.equal(callback.searchParams.get("state"), "integration-state");

  response = await fetch(`${fx.base}/plugin/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code"), redirect_uri: CALLBACK, client_id: registration.client_id, code_verifier: VERIFIER, resource: RESOURCE }),
  });
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.equal(tokens.token_type, "Bearer");
  return { accessToken: tokens.access_token, cookie, csrf };
}

test("browser OAuth connects an exact account to the real HTTP MCP transport and disconnect revokes its session", async (t) => {
  const fx = await fixture();
  let client;
  t.after(async () => {
    await client?.close().catch(() => {});
    await new Promise((resolve) => fx.server.close(resolve));
    await rm(fx.directory, { recursive: true, force: true });
  });

  let response = await fetch(`${fx.base}/mcp`, { redirect: "manual" });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="panelavo:access"`);

  response = await fetch(`${fx.base}/privacy`);
  assert.equal(
    response.headers.get("content-security-policy"),
    "default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  assert.doesNotMatch(response.headers.get("content-security-policy"), /chatgpt\.example/);

  const authorization = await authorize(fx);
  const transport = new StreamableHTTPClientTransport(new URL(`${fx.base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${authorization.accessToken}` } },
  });
  client = new Client({ name: "panelavo-integration-test", version: "1" });
  await client.connect(transport);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), [
    "panelavo_report_issue",
    "panelavo_get_guide",
    "panelavo_get_profile",
    "panelavo_connected_servers",
    "panelavo_list_websites",
    "panelavo_available_actions",
    "panelavo_read_server",
    "panelavo_change_server",
    "panelavo_ssh_command",
  ]);

  const report = await client.callTool({ name: "panelavo_report_issue", arguments: { category: "limitation", title: "Missing status detail", description: "The action result omits a useful status explanation." } });
  assert.equal(report.structuredContent.status, "received");
  assert.equal(fx.store.snapshot().feedbackReports[0].accountId, fx.owner.id);
  assert.equal(fx.remoteCalls.length, 0, "reporting does not contact a native server");

  const servers = await client.callTool({ name: "panelavo_connected_servers", arguments: {} });
  assert.deepEqual(servers.structuredContent.servers.map((row) => row.serverId), [fx.ownServerId]);
  assert.equal(servers.structuredContent.servers[0].serverIp, "91.108.104.57");
  assert.equal(servers.structuredContent.servers[0].region, "Mumbai");

  const read = await client.callTool({ name: "panelavo_read_server", arguments: { serverId: fx.ownServerId, tool: "panelavo_list_sites", arguments: {} } });
  assert.deepEqual(read.structuredContent, { sites: [{ id: "1", domain: "example.com" }] });
  const crossAccount = await client.callTool({ name: "panelavo_read_server", arguments: { serverId: fx.otherServerId, tool: "panelavo_list_sites", arguments: {} } });
  assert.equal(crossAccount.isError, true);
  assert.match(crossAccount.content[0].text, /not currently connected/i);
  assert.equal(fx.remoteCalls.some((call) => call.connectionId === fx.otherServerId), false);

  const grant = fx.store.snapshot().pluginGrants.find((row) => row.accountId === fx.owner.id && !row.revokedAt);
  assert.ok(grant);
  response = await fetch(`${fx.base}/plugin/oauth/disconnect`, { method: "POST", redirect: "manual", ...form({ grantId: grant.id, csrf: authorization.csrf }, authorization.cookie) });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/chatgpt?disconnected=1");
  await assert.rejects(() => client.listTools(), /401|Unauthorized|HTTP/i);
});

test("legacy ChatGPT HTTP clients receive portable data and explicit result-delivery instructions", async (t) => {
  const fx = await fixture();
  t.after(async () => { await new Promise((resolve) => fx.server.close(resolve)); await rm(fx.directory, { recursive: true, force: true }); });
  const authorization = await authorize(fx);
  const decode = async (response, id) => {
    assert.equal(response.status, 200);
    const body = await response.text();
    if (response.headers.get("content-type")?.includes("application/json")) return JSON.parse(body);
    const frames = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    const frame = frames.find((row) => row.id === id);
    assert.ok(frame, "HTTP stream must deliver its final JSON-RPC result and terminate");
    return frame;
  };
  for (const protocolVersion of ["2025-03-26", "2025-11-25"]) {
    const headers = { authorization: `Bearer ${authorization.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    let response = await fetch(`${fx.base}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "legacy-chatgpt-test", version: "1" } } }) });
    const session = response.headers.get("mcp-session-id");
    const initialized = await decode(response, 1);
    assert.match(initialized.result.instructions, /explicitly emit each awaited tool result/);
    assert.ok(session);
    Object.assign(headers, { "mcp-session-id": session, "mcp-protocol-version": protocolVersion });
    response = await fetch(`${fx.base}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assert.ok([200, 202].includes(response.status)); await response.text();
    response = await fetch(`${fx.base}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "panelavo_list_websites", arguments: {} } }) });
    const result = await decode(response, 2);
    assert.equal(result.result.isError, undefined);
    assert.equal(result.result.structuredContent.totalWebsites, 1);
    assert.equal(JSON.parse(result.result.content[0].text).servers[0].websites[0].domain, "example.com");
    assert.equal(result.result._meta?.["openai/outputTemplate"], undefined);
    await fetch(`${fx.base}/mcp`, { method: "DELETE", headers });
  }
});
