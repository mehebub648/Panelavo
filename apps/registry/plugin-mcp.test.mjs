import test from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createAccountPluginMcpServer, normalizePluginResult } from "./plugin-mcp.mjs";
import { ServerAuthorizationError } from "./cloud-remote.mjs";

const ACCOUNT = "123e4567-e89b-42d3-a456-426614174000";
const OTHER = "223e4567-e89b-42d3-a456-426614174000";
const SERVER = "323e4567-e89b-42d3-a456-426614174000";
const OTHER_SERVER = "423e4567-e89b-42d3-a456-426614174000";
const LATER_SERVER = "523e4567-e89b-42d3-a456-426614174000";
const HUGE_SCHEMA_MARKER = `huge-schema-${"x".repeat(180_000)}`;
const INTERNAL_NATIVE_TOOLS = [
  "panelavo_report_issue",
  "panelavo_request_account_ssh_authorization",
  "panelavo_get_account_ssh_authorization",
  "panelavo_revoke_account_ssh_authorization",
  "panelavo_prepare_account_ssh_command",
  "panelavo_prepare_cloud_interface",
  "panelavo_request_cloud_ssh_authorization",
  "panelavo_get_cloud_ssh_authorization",
  "panelavo_revoke_cloud_ssh_authorization",
  "panelavo_prepare_cloud_ssh_command",
];

function fixture({ nativeConfirmation = false, nativeFailure = false, accessPolicyProtocol = 1, freshUpdateStatus } = {}) {
  const nativeState = "native-signed-state";
  const state = {
    accounts: [
      { id: ACCOUNT, username: "alice", displayName: "Alice", sessionVersion: 3 },
      { id: OTHER, username: "other", displayName: "Other", sessionVersion: 0 },
    ],
    connections: [
      { id: SERVER, accountId: ACCOUNT, status: "active", encryptedCredentials: "encrypted", serverIp: "91.108.104.57", region: "Mumbai", nickname: "Main", origin: "https://first.example", remoteUser: { id: "local-1", username: "mukut", panelRole: "admin" } },
      { id: OTHER_SERVER, accountId: OTHER, status: "active", encryptedCredentials: "encrypted", serverIp: "203.0.113.9", region: "Other", origin: "https://other.example", remoteUser: { id: "local-other", username: "other-local", panelRole: "admin" } },
    ],
  };
  const calls = [], diagnosticCalls = [], confirmations = [];
  const localClient = (connectionId, elicit) => ({
    async listTools() {
      return { tools: [
        { name: "panelavo_whoami", annotations: { readOnlyHint: true } },
        ...(accessPolicyProtocol !== "missing" ? [{ name: "panelavo_get_installation_identity", title: "Identify installation", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] : []),
        ...(freshUpdateStatus ? [{ name: "panelavo_get_update_status", title: "Check updates", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] : []),
        { name: "panelavo_list_sites", title: "Read sites", description: `List sites ${"detail ".repeat(100)}`, inputSchema: { type: "object", properties: { query: { type: "string", description: HUGE_SCHEMA_MARKER } } }, outputSchema: { type: "object", properties: { sites: { type: "array", items: { type: "string" } } } }, annotations: { readOnlyHint: true, destructiveHint: false }, _meta: { privateDetail: HUGE_SCHEMA_MARKER } },
        { name: "panelavo_change_site", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true } },
        { name: "panelavo_manage_site_section", inputSchema: { type: "object", properties: { domain: { type: "string" }, section: { type: "string" }, operation: { type: "object" } } }, annotations: { readOnlyHint: false, destructiveHint: true } },
        { name: "panelavo_start_site_job", inputSchema: { type: "object", properties: { domain: { type: "string" }, job: { oneOf: [{ type: "object", properties: { kind: { const: "deploy" }, plan: { enum: ["compose", "node"] } } }, { type: "object", properties: { kind: { const: "backup" } } }, { type: "object", properties: { kind: { const: "operation" } } }] } } }, annotations: { readOnlyHint: false, destructiveHint: true } },
        ...INTERNAL_NATIVE_TOOLS.map((name) => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: false } })),
      ] };
    },
    async callTool(request, options) {
      calls.push({ connectionId, ...request });
      const connection = state.connections.find((row) => row.id === connectionId);
      if (request.name === "panelavo_whoami") return { structuredContent: { id: connection.remoteUser.id, username: connection.remoteUser.username, role: "Admin", capabilities: { readWebsites: true, manageWebsites: connectionId === SERVER, createWebsites: false, hostWebsiteRepairs: false } } };
      if (request.name === "panelavo_get_installation_identity") {
        diagnosticCalls.push(calls.pop());
        if (accessPolicyProtocol === "error") throw new Error("identity unavailable");
        return { structuredContent: { serverId: connectionId, version: "0.1.199", ...(accessPolicyProtocol === null ? {} : { accessPolicyProtocol }) } };
      }
      if (request.name === "panelavo_get_update_status") {
        diagnosticCalls.push(calls.pop());
        assert.deepEqual(request.arguments, { checkRemote: true });
        return { structuredContent: freshUpdateStatus };
      }
      if (request.name === "panelavo_change_site") {
        if (nativeFailure instanceof Error) throw nativeFailure;
        if (nativeFailure) throw new Error("Transport lost after submission: synthetic-private-error");
        if (nativeConfirmation === "input_required") {
          assert.equal(options.allowInputRequired, true);
          if (!request.requestState) return {
            resultType: "input_required", requestState: nativeState,
            inputRequests: { native_confirmation: { method: "elicitation/create", params: {
              mode: "form", message: "Protect the selected website?",
              requestedSchema: { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] },
            } } },
          };
          assert.equal(request.requestState, nativeState);
          const response = request.inputResponses.native_confirmation;
          confirmations.push(response);
          return { content: [{ type: "text", text: "native decision" }], structuredContent: { changed: response.action === "accept" && response.content?.confirm === true } };
        }
        if (nativeConfirmation === "legacy_elicit") {
          const result = await elicit({ mode: "form", message: "Delete the selected website?", requestedSchema: { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] } });
          confirmations.push(result);
          return { content: [{ type: "text", text: "changed" }], structuredContent: { changed: result.action === "accept" } };
        }
        return { content: [{ type: "text", text: "changed" }], structuredContent: { changed: true } };
      }
      return { content: [{ type: "text", text: "read", _meta: { "ui/resourceUri": "ui://private" } }], structuredContent: { sites: [{ id: "1", domain: "example.com", aliases: ["www.example.com"] }] }, _meta: { "openai/outputTemplate": "ui://native-session" } };
    },
  });
  const management = {
    async withAccountClient(accountId, connectionId, work, elicit) {
      const connection = state.connections.find((row) => row.id === connectionId && row.accountId === accountId);
      if (!connection) throw new Error("cross-account");
      return work(localClient(connectionId, elicit), { actorId: connection.remoteUser.id, credentialFingerprint: "a".repeat(64) });
    },
  };
  return { state, store: { snapshot: () => structuredClone(state), mutate: async work => work(state) }, management, calls, diagnosticCalls, confirmations, policy: { effective: () => ({ mode: "allow" }), authorize: async () => ({ authorized: true }), revalidate: () => {} } };
}

async function connect(fx, onElicit = async () => ({ action: "decline" }), options = {}) {
  const makeServer = () => createAccountPluginMcpServer({ auth: { accountId: ACCOUNT, sessionVersion: 3, ...options.auth }, store: fx.store, management: fx.management, accessPolicy: fx.policy, accountSsh: options.accountSsh, origin: "https://panelavo.cloud" });
  const client = new Client({ name: "plugin-test", version: "1" }, { capabilities: { elicitation: {} }, ...options.clientOptions });
  client.setRequestHandler("elicitation/create", onElicit);
  if (options.clientOptions?.versionNegotiation) {
    const servers = [];
    const handler = createMcpHandler(() => { const server = makeServer(); servers.push(server); return server; }, { legacy: "reject" });
    const transport = new StreamableHTTPClientTransport(new URL("https://panelavo.cloud/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) });
    await client.connect(transport);
    return { client, server: { close: () => Promise.all(servers.map(server => server.close())) } };
  }
  const server = makeServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

test("SDK client lists dynamic own servers with live local identities and permissions", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  let result = await connected.client.callTool({ name: "panelavo_connected_servers", arguments: {} });
  assert.equal(result.structuredContent.servers.length, 1);
  assert.deepEqual(result.structuredContent.servers[0], {
    serverId: SERVER, serverIp: "91.108.104.57", nickname: "Main", region: "Mumbai", origin: "https://first.example", localUsername: "mukut", status: "active", available: true,
    identity: { id: "local-1", username: "mukut", role: "Admin", capabilities: { readWebsites: true, manageWebsites: true, createWebsites: false, hostWebsiteRepairs: false } },
  });
  fx.state.connections.push({ id: LATER_SERVER, accountId: ACCOUNT, status: "active", encryptedCredentials: "encrypted", serverIp: "187.124.29.68", region: "Frankfurt", origin: "https://later.example", remoteUser: { id: "local-later", username: "mukut", panelRole: "admin" } });
  result = await connected.client.callTool({ name: "panelavo_connected_servers", arguments: {} });
  assert.deepEqual(result.structuredContent.servers.map((row) => row.serverId), [SERVER, LATER_SERVER]);
  assert.equal(result.structuredContent.servers.some((row) => row.serverId === OTHER_SERVER), false);
});

test("a server turned off for AI apps is hidden and refused before a remote client is used", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  fx.state.connections.push({ id: LATER_SERVER, accountId: ACCOUNT, status: "active", aiAccess: false, encryptedCredentials: "encrypted", serverIp: "187.124.29.68", region: "Frankfurt", origin: "https://later.example", remoteUser: { id: "local-later", username: "mukut", panelRole: "admin" } });
  const listed = await connected.client.callTool({ name: "panelavo_connected_servers", arguments: {} });
  assert.deepEqual(listed.structuredContent.servers.map((row) => row.serverId), [SERVER]);
  const sites = await connected.client.callTool({ name: "panelavo_list_websites", arguments: {} });
  assert.deepEqual(sites.structuredContent.servers.map((row) => row.serverId), [SERVER]);
  const rejected = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: LATER_SERVER, toolName: "panelavo_list_sites" } });
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected.content), /turned off for this server/);
  const named = await connected.client.callTool({ name: "panelavo_list_websites", arguments: { serverId: LATER_SERVER } });
  assert.equal(named.isError, true);
  assert.equal(fx.calls.some((call) => call.connectionId === LATER_SERVER), false);
});

test("cross-account server IDs are rejected before a remote client is used", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const rejected = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: OTHER_SERVER, toolName: "panelavo_list_sites" } });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /not currently connected/i);
  assert.equal(fx.calls.some((row) => row.connectionId === OTHER_SERVER), false);
});

test("server recovery links identify only the affected owned connection", async (t) => {
  const fx = fixture();
  fx.management.withAccountClient = async () => { throw new ServerAuthorizationError(); };
  const connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const recoveryUrl = `https://panelavo.cloud/servers/${SERVER}`;

  const discovered = await connected.client.callTool({ name: "panelavo_connected_servers", arguments: {} });
  assert.equal(discovered.structuredContent.servers.length, 1);
  assert.equal(discovered.structuredContent.servers[0].status, "reauthorize");
  assert.equal(discovered.structuredContent.servers[0].reconnectUrl, recoveryUrl);

  fx.state.connections[0].status = "reauthorize";
  const websites = await connected.client.callTool({ name: "panelavo_list_websites", arguments: { serverId: SERVER } });
  assert.equal(websites.structuredContent.servers[0].status, "unavailable");
  assert.equal(websites.structuredContent.servers[0].reconnectUrl, recoveryUrl);
  for (const [name, args] of [["panelavo_available_actions", {}], ["panelavo_read_server", { tool: "panelavo_list_sites" }], ["panelavo_change_server", { tool: "panelavo_change_site" }]]) {
    const result = await connected.client.callTool({ name, arguments: { serverId: SERVER, ...args } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.reason, "server_authorization_required");
    assert.equal(result.structuredContent.reconnectUrl, recoveryUrl);
    assert.equal(result.structuredContent.executionStatus, "not_executed");
    assert.equal(result.structuredContent.automaticRetry, false);
  }

  fx.state.connections[0].status = "active";
  fx.management.withAccountClient = async () => { throw new Error("temporary outage"); };
  const offline = await connected.client.callTool({ name: "panelavo_list_websites", arguments: { serverId: SERVER } });
  assert.equal(offline.structuredContent.servers[0].status, "unavailable");
  assert.equal(offline.structuredContent.servers[0].reconnectUrl, undefined);
});

test("a server authorization failure after mutation dispatch preserves the unknown outcome", async (t) => {
  const fx = fixture({ nativeFailure: new ServerAuthorizationError() });
  const connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const result = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site" } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.executionStatus, "unknown");
  assert.equal(result.structuredContent.automaticRetry, false);
  assert.match(result.structuredContent.message, /Check the website or job status before retrying/);
  assert.equal(fx.calls.filter((call) => call.name === "panelavo_change_site").length, 1);
});

test("issue reporting persists sanitized feedback without native access, confirmation or write policy", async (t) => {
  const fx = fixture();
  fx.state.connections[0].status = "reconnect_required";
  fx.management.withAccountClient = async () => { throw new Error("Native server unavailable"); };
  fx.policy.authorize = async () => { throw new Error("Server writes blocked"); };
  const connected = await connect(fx, async () => { throw new Error("Reporting must not ask for a server change"); });
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const tools = (await connected.client.listTools()).tools;
  assert.equal(tools.length, 9);
  assert.equal(tools.find((tool) => tool.name === "panelavo_report_issue").annotations.destructiveHint, false);
  const args = { category: "bug", title: "Operations result missing", description: "A result is blank. Authorization: Bearer hidden-report-credential", serverId: SERVER, toolName: "panelavo_read_server" };
  let result = await connected.client.callTool({ name: "panelavo_report_issue", arguments: args });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.status, "received");
  assert.equal(result.structuredContent.duplicate, false);
  assert.equal(fx.state.feedbackReports.length, 1);
  assert.doesNotMatch(JSON.stringify(fx.state.feedbackReports), /hidden-report-credential/);
  assert.equal(fx.state.feedbackReports[0].accountId, ACCOUNT);
  result = await connected.client.callTool({ name: "panelavo_report_issue", arguments: args });
  assert.equal(result.structuredContent.duplicate, true);
  assert.equal(fx.state.feedbackReports.length, 1);
  result = await connected.client.callTool({ name: "panelavo_report_issue", arguments: { ...args, serverId: OTHER_SERVER } });
  assert.equal(result.isError, true);
  fx.state.accounts[0].sessionVersion += 1;
  result = await connected.client.callTool({ name: "panelavo_report_issue", arguments: { ...args, title: "Another observation" } });
  assert.equal(result.isError, true);
  assert.equal(fx.state.feedbackReports.length, 1);
  assert.equal(fx.calls.length, 0);
});

test("connected servers reveal only safe owned SSH account identities to revision-2 SSH grants", async (t) => {
  const fx = fixture(), modelCalls = [];
  const accountSsh = {
    async model({ account, connectionId }) {
      modelCalls.push({ accountId: account.id, connectionId });
      assert.equal(account.id, ACCOUNT);
      assert.equal(connectionId, SERVER);
      return { authorizations: [{
        id: "623e4567-e89b-42d3-a456-426614174000", unixUser: "root", uid: 0, isRoot: true, status: "approved",
        publicKeyFingerprint: "SHA256:public", hostKeyFingerprint: "SHA256:host",
        approvalUrl: "https://native.example/private", encryptedPrivateKey: "must-not-leak", commandNonce: "must-not-leak",
      }] };
    },
  };
  const connected = await connect(fx, undefined, { auth: { grantRevision: 2, canUseAccountSsh: true }, accountSsh });
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const result = await connected.client.callTool({ name: "panelavo_connected_servers", arguments: {} });
  assert.deepEqual(result.structuredContent.servers[0].sshAccounts, [{
    id: "623e4567-e89b-42d3-a456-426614174000", unixUser: "root", uid: 0, isRoot: true, status: "approved",
    publicKeyFingerprint: "SHA256:public", hostKeyFingerprint: "SHA256:host",
  }]);
  assert.deepEqual(modelCalls, [{ accountId: ACCOUNT, connectionId: SERVER }]);
  const discover = (toolName) => connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER, toolName } });
  const overview = await discover();
  const compact = overview.structuredContent.tools.find((tool) => tool.name === "panelavo_ssh_command");
  const exact = await discover(compact.name);
  assert.equal(exact.structuredContent.tools[0].policy, compact.policy);
  assert.ok(exact.structuredContent.tools[0].inputSchema.required.includes("sshAccountId"));
  assert.match(exact.structuredContent.nextStep, /directly/);
  assert.doesNotMatch(JSON.stringify(result.structuredContent), /approvalUrl|encryptedPrivateKey|commandNonce|must-not-leak/);
});

test("legacy and revision-2 grants without SSH scope keep the connected-server response unchanged", async (t) => {
  for (const auth of [{}, { grantRevision: 2, canUseAccountSsh: false }]) {
    const fx = fixture(); let modelCalls = 0;
    const connected = await connect(fx, undefined, { auth, accountSsh: { async model() { modelCalls += 1; return { authorizations: [] }; } } });
    t.after(async () => { await connected.client.close(); await connected.server.close(); });
    const result = await connected.client.callTool({ name: "panelavo_connected_servers", arguments: {} });
    assert.equal("sshAccounts" in result.structuredContent.servers[0], false);
    assert.equal(modelCalls, 0);
  }
});

test("action overview stays compact and one exact name returns only its current full schema", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  assert.deepEqual(overview.structuredContent.confirmationSupport, { defaultChannel: "conversation", askEnforcement: "ai_instruction", allowRequiresConfirmation: false, blockEnforcement: "server" });
  assert.equal(overview.structuredContent.tools.length, 6);
  const compact = overview.structuredContent.tools.find((tool) => tool.name === "panelavo_list_sites");
  assert.deepEqual(compact.annotations, { readOnlyHint: true, destructiveHint: false });
  assert.equal(compact.description.length, 320);
  assert.equal("inputSchema" in compact, false);
  assert.equal("outputSchema" in compact, false);
  assert.equal("_meta" in compact, false);
  assert.doesNotMatch(JSON.stringify(overview.structuredContent), /huge-schema-/);
  assert.ok(JSON.stringify(overview.structuredContent).length < 5_000);
  assert.match(overview.structuredContent.nextStep, /exact toolName/);

  const exact = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER, toolName: "panelavo_list_sites" } });
  assert.deepEqual(exact.structuredContent.confirmationSupport, overview.structuredContent.confirmationSupport);
  assert.equal(exact.structuredContent.tools.length, 1);
  assert.equal(exact.structuredContent.tools[0].name, "panelavo_list_sites");
  assert.equal(exact.structuredContent.tools[0].inputSchema.properties.query.description, HUGE_SCHEMA_MARKER);
  assert.deepEqual(exact.structuredContent.tools[0].outputSchema.properties.sites.items, { type: "string" });
  assert.equal(exact.structuredContent.tools[0]._meta, undefined);
  assert.ok(JSON.stringify(exact.structuredContent).length > 180_000);
  assert.match(exact.structuredContent.nextStep, /panelavo_read_server/);

  const unknown = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER, toolName: "panelavo_missing_action" } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not available to the linked account/i);
});

test("action discovery reports effective nested job policies instead of only the wrapper", async (t) => {
  const fx = fixture();
  fx.policy.effective = ({ tool, args }) => {
    if (tool !== "panelavo_start_site_job") return { mode: "allow", category: "write" };
    const mode = args.job?.kind === "deploy" ? "allow" : args.job?.kind === "backup" ? "block" : args.job?.kind === "operation" ? "ask" : "allow";
    return { mode, category: args.job?.kind ? "write" : "write" };
  };
  const connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });

  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  const compact = overview.structuredContent.tools.find((tool) => tool.name === "panelavo_start_site_job");
  assert.deepEqual({ policy: compact.policy, policyScope: compact.policyScope, unknownActionPolicy: compact.unknownActionPolicy }, { policy: "varies", policyScope: "known-actions", unknownActionPolicy: "ask" });
  assert.equal("actionPolicies" in compact, false, "the compact catalog stays compact");

  const exact = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER, toolName: "panelavo_start_site_job" } });
  const detailed = exact.structuredContent.tools[0];
  assert.deepEqual({ policy: detailed.policy, policyScope: detailed.policyScope, wrapperPolicy: detailed.wrapperPolicy, unknownActionPolicy: detailed.unknownActionPolicy }, { policy: "varies", policyScope: "known-actions", wrapperPolicy: "allow", unknownActionPolicy: "ask" });
  assert.deepEqual(detailed.actionPolicies.map(({ action, policy, category }) => ({ action, policy, category })), [
    { action: "deploy", policy: "allow", category: "write" },
    { action: "backup", policy: "block", category: "write" },
    { action: "operation", policy: "ask", category: "write" },
  ]);
});

test("internal native connection tools stay hidden and cannot pass either generic gateway", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });

  const advertised = await connected.client.listTools();
  assert.ok(advertised.tools.some((tool) => tool.name === "panelavo_ssh_command"), "the authorized account SSH facade remains available");
  for (const name of INTERNAL_NATIVE_TOOLS) assert.equal(advertised.tools.some((tool) => tool.name === name), name === "panelavo_report_issue", "feedback has its own Cloud tool but is hidden from native action discovery");

  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  assert.equal(overview.structuredContent.tools.length, 6);
  for (const name of INTERNAL_NATIVE_TOOLS) {
    assert.equal(overview.structuredContent.tools.some((tool) => tool.name === name), false);
    const exact = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER, toolName: name } });
    assert.equal(exact.isError, true);
    assert.match(exact.content[0].text, /not available to the linked account/i);

    for (const gateway of ["panelavo_read_server", "panelavo_change_server"]) {
      const result = await connected.client.callTool({ name: gateway, arguments: { serverId: SERVER, tool: name, arguments: {} } });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /internal server connection tool/i);
    }
  }
  assert.equal(fx.calls.length, 0);
});

test("read and change gateways enforce the selected tool's live read-only annotation", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const read = await connected.client.callTool({ name: "panelavo_read_server", arguments: { serverId: SERVER, tool: "panelavo_list_sites", arguments: {} } });
  assert.deepEqual(read.structuredContent, { sites: [{ id: "1", domain: "example.com", aliases: ["www.example.com"] }] });
  assert.equal(read._meta, undefined); assert.equal(read.content[0]._meta, undefined);
  const writeThroughRead = await connected.client.callTool({ name: "panelavo_read_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: {} } });
  assert.equal(writeThroughRead.isError, true);
  assert.match(writeThroughRead.content[0].text, /changes server data/i);
  const readThroughWrite = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_list_sites", arguments: {} } });
  assert.equal(readThroughWrite.isError, true);
  assert.match(readThroughWrite.content[0].text, /read-only action/i);
});

test("Allow and Ask execute without a host prompt while Block stops before the remote call", async (t) => {
  for (const mode of ["allow", "ask", "block"]) {
    const fx = fixture();
    let prompts = 0;
    fx.policy.authorize = async () => {
      if (mode === "block") throw Object.assign(new Error("blocked by policy"), { status: 403 });
      return { authorized: true, mode, ...(mode === "ask" ? { askUser: true, instruction: "Ask the human before invoking." } : {}), authorization: { mode } };
    };
    const connected = await connect(fx, async () => { prompts += 1; throw new Error("No prompt expected"); });
    t.after(async () => { await connected.client.close(); await connected.server.close(); });
    const result = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { domain: "example.com" } } });
    if (mode === "block") assert.equal(result.isError, true);
    else assert.deepEqual(result.structuredContent, { changed: true });
    assert.equal(prompts, 0);
    assert.equal(fx.calls.length, mode === "block" ? 0 : 1);
  }
});

test("legacy connected-server confirmation protocols fail closed without a prompt, response, or link", async (t) => {
  for (const nativeConfirmation of ["input_required", "legacy_elicit"]) {
    const fx = fixture({ nativeConfirmation });
    let prompts = 0;
    const connected = await connect(fx, async () => { prompts += 1; return { action: "accept", content: { confirm: true } }; });
    t.after(async () => { await connected.client.close(); await connected.server.close(); });
    const result = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { domain: "example.com" } } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.executionStatus, "not_executed");
    assert.equal(result.structuredContent.automaticRetry, false);
    assert.match(result.structuredContent.message, /capability report conflicts with execution/i);
    assert.equal(prompts, 0);
    assert.equal(fx.confirmations.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /approvalUrl|inputResponses|requestState/);
  }
});

test("legacy servers are blocked during discovery with a fresh version-safe compatibility diagnosis", async (t) => {
  const fx = fixture({ accessPolicyProtocol: null, freshUpdateStatus: { status: "ahead", currentVersion: "0.1.199", remoteVersion: "0.1.143", installedBrokerProtocol: 34, requiredBrokerProtocol: 27, brokerState: "healthy" } }), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });

  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  assert.deepEqual(overview.structuredContent.accessPolicyCompatibility.freshUpdateStatus, { checked: true, requestedRemoteCheck: true, status: "ahead", currentVersion: "0.1.199", remoteVersion: "0.1.143", installedBrokerProtocol: 34, requiredBrokerProtocol: 27, brokerState: "healthy" });
  assert.match(overview.structuredContent.accessPolicyCompatibility.message, /fresh remote check/i);
  assert.match(overview.structuredContent.accessPolicyCompatibility.message, /do not downgrade/i);
  assert.equal(overview.structuredContent.tools.find((tool) => tool.name === "panelavo_change_site").policy, "block");
  assert.equal(overview.structuredContent.tools.find((tool) => tool.name === "panelavo_list_sites").policy, "allow");

  const detailed = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER, toolName: "panelavo_manage_site_section" } });
  const sectionPolicy = detailed.structuredContent.tools[0];
  assert.equal(sectionPolicy.policy, "block");
  assert.equal(sectionPolicy.wrapperPolicy, "block");
  assert.equal(sectionPolicy.unknownActionPolicy, "block");
  assert.equal(sectionPolicy.configuredPolicy, "allow");
  assert.ok(sectionPolicy.actionPolicies.length > 0);
  assert.ok(sectionPolicy.actionPolicies.every((item) => item.policy === "block" && item.configuredPolicy === "allow"));
  assert.match(sectionPolicy.instruction, /does not declare conversational access-policy protocol/i);

  const result = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { domain: "example.com" } } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.executionStatus, "not_executed");
  assert.equal(result.structuredContent.accessPolicyCompatibility.status, "blocked");
  assert.ok(fx.diagnosticCalls.filter((call) => call.name === "panelavo_get_update_status").every((call) => call.arguments.checkRemote === true));
  assert.equal(fx.calls.some((call) => call.name === "panelavo_change_site"), false);
});

test("missing or unreadable compatibility capability fails writes closed while preserving reads", async (t) => {
  for (const accessPolicyProtocol of ["missing", "error"]) {
    const fx = fixture({ accessPolicyProtocol }), connected = await connect(fx);
    t.after(async () => { await connected.client.close(); await connected.server.close(); });
    const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
    assert.equal(overview.structuredContent.accessPolicyCompatibility.status, "blocked");
    assert.equal(overview.structuredContent.accessPolicyCompatibility.reason, "capability_unavailable");
    assert.equal(overview.structuredContent.tools.find((tool) => tool.name === "panelavo_change_site").policy, "block");
    assert.equal(overview.structuredContent.tools.find((tool) => tool.name === "panelavo_list_sites").policy, "allow");
    const write = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { domain: "example.com" } } });
    assert.equal(write.isError, true);
    assert.equal(write.structuredContent.executionStatus, "not_executed");
    assert.match(write.structuredContent.message, /could not be verified/i);
    assert.equal(fx.calls.some((call) => call.name === "panelavo_change_site"), false);
    const read = await connected.client.callTool({ name: "panelavo_read_server", arguments: { serverId: SERVER, tool: "panelavo_list_sites", arguments: {} } });
    assert.equal(read.isError, undefined);
  }
});

test("non-integer protocol claims do not pass compatibility checks", async (t) => {
  const fx = fixture({ accessPolicyProtocol: "1" }), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  assert.equal(overview.structuredContent.accessPolicyCompatibility.status, "blocked");
  assert.equal(overview.structuredContent.tools.find((tool) => tool.name === "panelavo_change_site").policy, "block");
});

test("a returned failed update status is not presented as a fresh remote check", async (t) => {
  const fx = fixture({ accessPolicyProtocol: null, freshUpdateStatus: { status: "failed", currentVersion: "0.1.199", remoteVersion: "0.1.143" } }), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  assert.equal(overview.structuredContent.accessPolicyCompatibility.freshUpdateStatus.checked, false);
  assert.equal(overview.structuredContent.accessPolicyCompatibility.freshUpdateStatus.requestedRemoteCheck, true);
  assert.match(overview.structuredContent.accessPolicyCompatibility.message, /no update recommendation is available/i);
});

test("declared conversational policy support preserves the configured action policy", async (t) => {
  const fx = fixture({ accessPolicyProtocol: 1 }), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const overview = await connected.client.callTool({ name: "panelavo_available_actions", arguments: { serverId: SERVER } });
  assert.deepEqual(overview.structuredContent.accessPolicyCompatibility, { status: "compatible", protocol: 1, version: "0.1.199" });
  assert.equal(overview.structuredContent.tools.find((tool) => tool.name === "panelavo_change_site").policy, "allow");
  const result = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { domain: "example.com" } } });
  assert.deepEqual(result.structuredContent, { changed: true });
});

test("stale per-action confirmation metadata and continuation fields are rejected before remote use", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const base = { name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { domain: "example.com" } } };
  for (const request of [
    { ...base, arguments: { ...base.arguments, arguments: { ...base.arguments.arguments, _panelavoConfirmation: { channel: "browser" } } } },
    { ...base, requestState: "stale" },
    { ...base, inputResponses: { confirmation: { action: "accept", content: { confirm: true } } } },
  ]) {
    const result = await connected.client.callTool(request);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no longer supported/i);
  }
  assert.equal(fx.calls.length, 0);
});

test("native transport uncertainty never claims failure or execution and never retries", async (t) => {
  const fx = fixture({ nativeFailure: true }), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const result = await connected.client.callTool({ name: "panelavo_change_server", arguments: { serverId: SERVER, tool: "panelavo_change_site", arguments: { password: "synthetic-private-password" } } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.executionStatus, "unknown");
  assert.equal(result.structuredContent.automaticRetry, false);
  assert.equal(fx.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private|approvalUrl|not executed|not run/);
});

test("typed website listing reports owned servers without action-catalog downloads", async (t) => {
  const fx = fixture(), connected = await connect(fx);
  t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const result = await connected.client.callTool({ name: "panelavo_list_websites", arguments: {} });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.totalWebsites, 1);
  assert.deepEqual(result.structuredContent.servers.map((row) => row.serverId), [SERVER]);
  assert.deepEqual(result.structuredContent.servers[0].websites, [{ id: "1", domain: "example.com", label: null, aliases: ["www.example.com"] }]);
  assert.equal(fx.calls[0].name, "panelavo_list_sites");
});

test("website listing executes Ask without a prompt and reports Block without remote use", async (t) => {
  for (const mode of ["block", "ask"]) {
    const fx = fixture();
    let prompts = 0;
    fx.policy.authorize = async () => { if (mode === "block") throw Object.assign(new Error("blocked"), { status: 403 }); return { authorized: true, mode: "ask", askUser: true, instruction: "Ask before invoking.", authorization: {} }; };
    const connected = await connect(fx, async () => { prompts += 1; throw new Error("No prompt expected"); }); t.after(async () => { await connected.client.close(); await connected.server.close(); });
    const result = await connected.client.callTool({ name: "panelavo_list_websites", arguments: {} });
    assert.equal(result.structuredContent.servers[0].status, mode === "block" ? "blocked" : "available");
    assert.equal(prompts, 0);
    assert.equal(fx.calls.length, mode === "block" ? 0 : 1);
  }
});

test("portable tool result normalization strips native UI metadata and preserves errors", () => {
  const normalized = normalizePluginResult({ content: [{ type: "text", text: "permission denied", _meta: { private: "session" } }], structuredContent: { error: "denied" }, isError: true, _meta: { "openai/outputTemplate": "ui://native" }, resultType: "complete" });
  assert.deepEqual(normalized, { content: [{ type: "text", text: "permission denied" }], structuredContent: { error: "denied" }, isError: true });
});

test("revocation while the remote client connects blocks the actual website read", async (t) => {
  const fx = fixture();
  fx.policy.revalidate = () => { throw Object.assign(new Error("revoked"), { status: 403 }); };
  const connected = await connect(fx); t.after(async () => { await connected.client.close(); await connected.server.close(); });
  const result = await connected.client.callTool({ name: "panelavo_list_websites", arguments: {} });
  assert.equal(result.structuredContent.servers[0].status, "blocked");
  assert.equal(fx.calls.length, 0);
});
