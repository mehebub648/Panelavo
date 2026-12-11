import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RegistryStore } from "./store.mjs";
import { canonicalPolicyAction, createAccessPolicy, getPolicySetting, isAdministrationTool, policyActionsForTool, policyArgumentsForAction, policyCapability, policyCategory, policyControlId, policyDefaultMode } from "./access-policy.mjs";

const ACCOUNT = "123e4567-e89b-42d3-a456-426614174000";
const OTHER = "223e4567-e89b-42d3-a456-426614174000";
const SERVER = "323e4567-e89b-42d3-a456-426614174000";
const GRANT = "423e4567-e89b-42d3-a456-426614174000";
const SECRET = "test-access-policy-secret-that-is-long-enough";
const auth = { accountId: ACCOUNT, clientId: "client", grantId: GRANT, credentialId: "credential" };

async function fixture(revision = 2) {
  const store = new RegistryStore(join(await mkdtemp(join(tmpdir(), "access-policy-")), "registry.json"));
  await store.load();
  await store.mutate((state) => {
    state.accounts.push({ id: ACCOUNT, sessionVersion: 0 }, { id: OTHER, sessionVersion: 0 });
    state.connections.push({ id: SERVER, accountId: ACCOUNT, status: "active", serverIp: "203.0.113.7", label: "Primary" });
    state.pluginGrants.push({ id: GRANT, accountId: ACCOUNT, clientId: "client", clientName: "Test ChatGPT app", sessionVersion: 0, capabilityRevision: revision, canAdminister: revision >= 2, canUseAccountSsh: revision >= 2, expiresAt: Date.now() + 60_000 });
    state.pluginAccessTokens.push({ id: "credential", grantId: GRANT, accountId: ACCOUNT, clientId: "client", sessionVersion: 0, expiresAt: Date.now() + 60_000 });
  });
  return { store, policy: createAccessPolicy({ store, origin: "https://panelavo.cloud", secret: SECRET }) };
}

test("classifies administration separately from website and account SSH", () => {
  assert.equal(isAdministrationTool("panelavo_manage_user"), true);
  assert.equal(policyCapability("panelavo_prepare_account_ssh_command"), "account-ssh");
  assert.equal(policyCapability("panelavo_list_sites"), "website");
  assert.equal(policyCategory({ tool: "panelavo_list_sites", readOnly: true }), "read");
  assert.equal(policyCategory({ tool: "panelavo_manage_user", args: { action: "update" }, readOnly: false }), "write");
  assert.equal(policyDefaultMode("read"), "allow");
  assert.equal(policyDefaultMode("unknown"), "ask");
  assert.deepEqual(policyActionsForTool("panelavo_manage_user"), ["update", "delete"]);
  assert.ok(policyActionsForTool("panelavo_manage_site_section").includes("cron-jobs.add"));
  assert.ok(policyActionsForTool("panelavo_manage_site_section").includes("backups.recover"));
  assert.ok(policyActionsForTool("panelavo_get_site_section").includes("env"));
  assert.deepEqual(policyActionsForTool("panelavo_update_panel_settings"), ["connection.rename", "connection.disconnect"]);
  assert.deepEqual(policyActionsForTool("panelavo_start_site_job"), ["deploy", "backup", "operation"]);
  assert.deepEqual(policyArgumentsForAction("panelavo_start_site_job", "deploy"), { job: { kind: "deploy" } });
  assert.deepEqual(policyActionsForTool("panelavo_create_linked_service"), []);
  assert.equal(canonicalPolicyAction("panelavo_manage_site_section", { section: "cron-jobs", operation: { action: "add" } }), "cron-jobs.add");
  assert.equal(canonicalPolicyAction("panelavo_manage_site_section", { section: "backups", operation: { action: "recover", id: "recovery-123" } }), "backups.recover");
  assert.equal(canonicalPolicyAction("panelavo_get_site_section", { section: "env" }), "env");
  assert.equal(canonicalPolicyAction("panelavo_update_panel_settings", { connection: { action: "disconnect" } }), "connection.disconnect");
  assert.equal(canonicalPolicyAction("panelavo_start_site_job", { job: { kind: "backup" } }), "backup");
  assert.match(policyControlId({ serverId: SERVER, tool: "panelavo_manage_site_section", action: "cron-jobs.add" }), /^policy-[A-Za-z0-9_-]+-[0-9a-f]{16}$/);
  assert.equal(policyControlId({ tool: "$read" }), policyControlId({ tool: "$read" }));
  assert.notEqual(policyControlId({ tool: "$read" }), policyControlId({ tool: "$write" }));
});

test("shared policy settings mirror exact runtime precedence and expose reset inheritance", () => {
  const policies = [
    { id: "other", accountId: OTHER, serverId: SERVER, tool: "panelavo_manage_user", action: "update", mode: "block" },
    { id: "account-category", accountId: ACCOUNT, serverId: null, tool: "$write", action: null, mode: "allow" },
    { id: "account-action", accountId: ACCOUNT, serverId: null, tool: "panelavo_manage_user", action: "update", mode: "ask" },
    { id: "server-category", accountId: ACCOUNT, serverId: SERVER, tool: "$write", action: null, mode: "block" },
    { id: "server-action", accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update", mode: "allow" },
  ];
  const exact = getPolicySetting({ policies, accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update" });
  assert.deepEqual({ mode: exact.mode, source: exact.source, category: exact.category, exactOverride: exact.exactOverride, inherited: exact.inherited, policyId: exact.policy.id, parentMode: exact.parent.mode, parentPolicyId: exact.parent.policy.id }, { mode: "allow", source: "policy", category: "write", exactOverride: true, inherited: false, policyId: "server-action", parentMode: "ask", parentPolicyId: "account-action" });
  const afterReset = getPolicySetting({ policies, accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update", skipExact: true });
  assert.deepEqual({ mode: afterReset.mode, source: afterReset.source, exactOverride: afterReset.exactOverride, inherited: afterReset.inherited, policyId: afterReset.policy.id, parent: afterReset.parent }, { mode: "ask", source: "policy", exactOverride: false, inherited: true, policyId: "account-action", parent: null });
  const safeRead = getPolicySetting({ policies: [], accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_list_sites" });
  assert.deepEqual({ mode: safeRead.mode, category: safeRead.category, source: safeRead.source }, { mode: "allow", category: "read", source: "default" });
  const unknown = getPolicySetting({ policies: [], accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_future_read" });
  assert.deepEqual({ mode: unknown.mode, category: unknown.category }, { mode: "ask", category: "unknown" });
  const envRead = getPolicySetting({ policies: [], accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", action: "env" });
  assert.deepEqual({ mode: envRead.mode, category: envRead.category }, { mode: "ask", category: "sensitive" });
  const ordinarySectionRead = getPolicySetting({ policies: [], accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", action: "logs" });
  assert.deepEqual({ mode: ordinarySectionRead.mode, category: ordinarySectionRead.category }, { mode: "allow", category: "read" });
  const futureSectionRead = getPolicySetting({ policies: [], accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", action: "future-section" });
  assert.deepEqual({ mode: futureSectionRead.mode, category: futureSectionRead.category }, { mode: "ask", category: "unknown" });
});

test("safe reads allow, writes and unknown actions ask, and account policy overrides by action", async () => {
  const fx = await fixture();
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_list_sites", args: {}, readOnly: true }).mode, "allow");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site", args: { action: "update" }, readOnly: false }).mode, "ask");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_future_tool", args: {} }).mode, "ask");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_future_read", args: {}, readOnly: true }).mode, "ask");
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_future_write", args: {}, readOnly: false }).mode, "ask");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "future-action" }, readOnly: false }).mode, "ask");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "update" }, readOnly: false }).mode, "allow");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", args: { section: "env" }, readOnly: true }).mode, "ask");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_read_file", args: { path: ".env.local" }, readOnly: true }).mode, "ask");
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site", action: "update", mode: "block" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site", args: { action: "update" }, readOnly: false }).mode, "block");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site", args: { action: "create" }, readOnly: false }).mode, "ask");
});

test("reviewed nested operations use their canonical action policies", async () => {
  const fx = await fixture();
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_domains", action: "remove-alias", mode: "block" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_configure_offsite_backup", action: "remove", mode: "ask" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_domains", args: { domain: "example.test", operation: { action: "remove-alias", domain: "www.example.test" } }, readOnly: false }).mode, "block");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_domains", args: { domain: "example.test", operation: { action: "add-alias", domain: "www.example.test" } }, readOnly: false }).mode, "allow");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_configure_offsite_backup", args: { domain: "example.test", operation: { action: "remove" } }, readOnly: false }).mode, "ask");
});

test("reviewed background jobs inherit write policy while unknown job kinds stay Ask", async () => {
  const fx = await fixture();
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  for (const kind of ["deploy", "backup", "operation"]) {
    const decision = fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", args: { domain: "example.test", job: { kind } }, readOnly: false });
    assert.deepEqual({ mode: decision.mode, category: decision.category, action: decision.action }, { mode: "allow", category: "write", action: kind });
  }
  let elicitationCount = 0;
  const permitted = await fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_start_site_job", args: { domain: "example.test", timeoutSeconds: 1800, job: { kind: "deploy", plan: "compose" } }, readOnly: false, context: { elicitInput: async () => { elicitationCount += 1; throw new Error("permitted actions must not elicit"); } } });
  assert.deepEqual({ authorized: permitted.authorized, mode: permitted.mode, category: permitted.decision.category, action: permitted.decision.action }, { authorized: true, mode: "allow", category: "write", action: "deploy" });
  assert.equal(elicitationCount, 0);
  const unknown = fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", args: { domain: "example.test", job: { kind: "future-job" } }, readOnly: false });
  assert.deepEqual({ mode: unknown.mode, category: unknown.category, action: unknown.action }, { mode: "ask", category: "unknown", action: "future-job" });
  const instructedUnknown = await fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_start_site_job", args: { domain: "example.test", job: { kind: "future-job" } }, readOnly: false, context: { elicitInput: async () => { elicitationCount += 1; throw new Error("Ask must not elicit"); } } });
  assert.deepEqual({ authorized: instructedUnknown.authorized, mode: instructedUnknown.mode, askUser: instructedUnknown.askUser }, { authorized: true, mode: "ask", askUser: true });
  assert.match(instructedUnknown.instruction, /Ask the human.+before invoking/i);
  assert.equal(elicitationCount, 0);
  assert.equal(fx.store.snapshot().appApprovals.length, 0);
});

test("Basic Auth shares catalog classification and respects exact security rules", async () => {
  const fx = await fixture();
  const tool = "panelavo_manage_site_section";
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  assert.ok(policyActionsForTool(tool).includes("security.basic-auth"));
  for (const action of ["security.basic-auth"]) {
    const args = policyArgumentsForAction(tool, action);
    const runtime = fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool, args, readOnly: false });
    const setting = getPolicySetting({ policies: fx.store.snapshot().appPolicies, accountId: ACCOUNT, serverId: SERVER, tool, action });
    assert.deepEqual({ category: runtime.category, mode: runtime.mode }, { category: "write", mode: "allow" }, action);
    assert.equal(setting.category, runtime.category, action);
    assert.equal(setting.mode, runtime.mode, action);
  }
  const args = { domain: "example.test", section: "security", operation: { action: "basic-auth", active: true, username: "test-user", password: "test-only-password" } };
  assert.equal((await fx.policy.authorize({ auth, serverId: SERVER, tool, args, readOnly: false })).mode, "allow");
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool, action: "security.basic-auth", mode: "block" });
  await assert.rejects(() => fx.policy.authorize({ auth, serverId: SERVER, tool, args, readOnly: false }), { code: "POLICY_BLOCKED" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool, action: "security.basic-auth", mode: "ask" });
  const ask = await fx.policy.authorize({ auth, serverId: SERVER, tool, args, readOnly: false });
  assert.deepEqual({ authorized: ask.authorized, mode: ask.mode, askUser: ask.askUser }, { authorized: true, mode: "ask", askUser: true });
  assert.equal(ask.approvalRequired, undefined);
  assert.equal(ask.approvalUrl, undefined);
  assert.equal(fx.store.snapshot().appApprovals.length, 0);
  const unknown = fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool, args: { ...args, operation: { action: "future-security-action" } }, readOnly: false });
  assert.deepEqual({ category: unknown.category, mode: unknown.mode }, { category: "unknown", mode: "ask" });
  assert.equal(JSON.stringify(fx.store.snapshot().appPolicyEvents).includes("test-only-password"), false);
});

test("background job exact Block and Ask policies override permitted writes", async () => {
  const fx = await fixture();
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", action: "deploy", mode: "block" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", action: "backup", mode: "ask" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", args: { job: { kind: "deploy", plan: "compose" } }, readOnly: false }).mode, "block");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", args: { job: { kind: "backup" } }, readOnly: false }).mode, "ask");
  await assert.rejects(() => fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_start_site_job", args: { job: { kind: "deploy", plan: "compose" } }, readOnly: false, context: { elicitInput: async () => { throw new Error("blocked actions must not elicit"); } } }), { code: "POLICY_BLOCKED" });
});

test("a section introduced by a newer server stays Ask until explicitly configured", async () => {
  const fx = await fixture();
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$read", mode: "allow" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", args: { domain: "example.test", section: "future-section" }, readOnly: true }).mode, "ask");
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", action: "future-section", mode: "block" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_get_site_section", args: { domain: "example.test", section: "future-section" }, readOnly: true }).mode, "block");
});

test("site-area, settings and job discriminators are isolated exact actions and otherwise stay Ask", async () => {
  const fx = await fixture();
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_section", args: { section: "cron-jobs", operation: { action: "add" } }, readOnly: false }).mode, "ask", "new nested actions do not inherit blanket write permission");
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_section", action: "cron-jobs.add", mode: "block" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_update_panel_settings", action: "connection.disconnect", mode: "block" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", action: "backup", mode: "allow" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_section", args: { section: "cron-jobs", operation: { action: "add" } }, readOnly: false }).mode, "block");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_site_section", args: { section: "backups", operation: { action: "create" } }, readOnly: false }).mode, "ask", "same action label in another area does not collide");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_update_panel_settings", args: { connection: { action: "disconnect" } }, readOnly: false }).mode, "block");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_start_site_job", args: { job: { kind: "backup" } }, readOnly: false }).mode, "allow");
});

test("policies cannot cross accounts or disconnected servers", async () => {
  const fx = await fixture();
  assert.throws(() => fx.policy.effective({ accountId: OTHER, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true }), { code: "SERVER_NOT_AVAILABLE" });
  assert.equal(await fx.policy.setPolicy({ accountId: OTHER, serverId: SERVER, tool: "$read", mode: "block" }), null);
  await fx.store.mutate((state) => { state.connections[0].status = "disconnected"; });
  assert.throws(() => fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true }), { code: "SERVER_NOT_AVAILABLE" });
});

test("reset removes only the exact owned policy and restores inheritance", async () => {
  const fx = await fixture();
  await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$write", mode: "allow" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update", mode: "block" });
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "delete", mode: "ask" });
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "update" }, readOnly: false }).mode, "block");

  const result = await fx.policy.removePolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update" });
  assert.equal(result.removed, true);
  assert.equal(result.policy.mode, "block");
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "update" }, readOnly: false }).mode, "allow");
  assert.equal(fx.store.snapshot().appPolicies.some((item) => item.action === "delete"), true, "a sibling action policy is retained");
  const event = fx.store.snapshot().appPolicyEvents.at(-1);
  assert.deepEqual({ type: event.type, accountId: event.accountId, serverId: event.serverId, tool: event.tool, action: event.action, previousMode: event.previousMode }, { type: "app.policy_reset", accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update", previousMode: "block" });

  assert.deepEqual(await fx.policy.removePolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update" }), { removed: false, policy: null });
  const eventCount = fx.store.snapshot().appPolicyEvents.length;
  assert.equal(await fx.policy.removePolicy({ accountId: OTHER, serverId: SERVER, tool: "$read" }), null);
  assert.equal(fx.store.snapshot().appPolicyEvents.length, eventCount, "an unowned reset records no event");
});

test("legacy grants retain website access but require revision two for administration", async () => {
  const fx = await fixture(1);
  assert.equal((await fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true })).authorized, true);
  await assert.rejects(() => fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_list_users", readOnly: true }), { code: "RECONSENT_REQUIRED" });
});

test("authorization requires the exact live app access credential", async () => {
  const fx = await fixture();
  await fx.store.mutate((state) => { state.pluginAccessTokens[0].revokedAt = Date.now(); });
  await assert.rejects(() => fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true }), { code: "INVALID_APP_CREDENTIAL" });
});

test("Ask returns an AI instruction without elicitation or approval state", async () => {
  const fx = await fixture();
  let elicitations = 0;
  const result = await fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "update", username: "bob", password: "must-not-store" }, readOnly: false, context: { elicitInput: async () => { elicitations += 1; throw new Error("Ask must not elicit"); } } });
  assert.deepEqual({ authorized: result.authorized, mode: result.mode, askUser: result.askUser }, { authorized: true, mode: "ask", askUser: true });
  assert.match(result.instruction, /Ask the human.+exact action.+before invoking/i);
  assert.equal(elicitations, 0);
  assert.equal(fx.store.snapshot().appApprovals.length, 0);
  const serialized = JSON.stringify(fx.store.snapshot());
  assert.equal(serialized.includes("must-not-store"), false);
  assert.equal(fx.store.snapshot().appPolicyEvents.some((item) => item.type.startsWith("app.approval_")), false);
});

test("Ask authorization remains bound to the live policy fingerprint", async () => {
  const fx = await fixture();
  const request = { auth, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "update", username: "bob" }, readOnly: false };
  const ask = await fx.policy.authorize(request);
  assert.equal(fx.policy.revalidate({ ...request, authorization: ask.authorization }).authorized, true);
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_manage_user", action: "update", mode: "allow" });
  assert.throws(() => fx.policy.revalidate({ ...request, authorization: ask.authorization }), { code: "AUTHORIZATION_CHANGED" });
});

test("Ask authorization cannot outlive its credential or active server connection", async () => {
  const revoked = await fixture();
  const request = { auth, serverId: SERVER, tool: "panelavo_manage_user", args: { action: "update" }, readOnly: false };
  const credentialBound = await revoked.policy.authorize(request);
  await revoked.store.mutate((state) => { state.pluginAccessTokens[0].revokedAt = Date.now(); });
  assert.throws(() => revoked.policy.revalidate({ ...request, authorization: credentialBound.authorization }), { code: "INVALID_APP_CREDENTIAL" });

  const disconnected = await fixture();
  const connectionBound = await disconnected.policy.authorize(request);
  await disconnected.store.mutate((state) => { state.connections[0].status = "disconnected"; });
  assert.throws(() => disconnected.policy.revalidate({ ...request, authorization: connectionBound.authorization }), { code: "SERVER_NOT_AVAILABLE" });
});

test("revalidation rejects changed policy after approval and accepts an unchanged live grant", async () => {
  const fx = await fixture();
  const allowed = await fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true });
  assert.equal(fx.policy.revalidate({ auth, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true, authorization: allowed.authorization }).authorized, true);
  await fx.policy.setPolicy({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_list_sites", mode: "ask" });
  assert.throws(() => fx.policy.revalidate({ auth, serverId: SERVER, tool: "panelavo_list_sites", readOnly: true, authorization: allowed.authorization }), { code: "AUTHORIZATION_CHANGED" });
});

test("permitting SSH requires the explicit root and sudo bypass warning acknowledgement", async () => {
  const fx = await fixture();
  await assert.rejects(() => fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$ssh", mode: "allow" }), { code: "SSH_RISK_ACKNOWLEDGEMENT_REQUIRED" });
  const item = await fx.policy.setPolicy({ accountId: ACCOUNT, tool: "$ssh", mode: "allow", acknowledgeSshRisk: true });
  assert.ok(item.sshRiskAcknowledgedAt);
});

test("account SSH commands stay blocked until an owned approval exists", async () => {
  const fx = await fixture();
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_prepare_account_ssh_command", args: {}, sensitive: true, readOnly: false }).mode, "block");
  await fx.store.mutate((state) => state.accountSshAuthorizations.push({ id: "523e4567-e89b-42d3-a456-426614174000", accountId: ACCOUNT, serverId: SERVER, status: "approved" }));
  assert.equal(fx.policy.effective({ accountId: ACCOUNT, serverId: SERVER, tool: "panelavo_prepare_account_ssh_command", args: {}, sensitive: true, readOnly: false }).mode, "ask");
});

test("Account SSH Ask returns an instruction only after enrollment", async () => {
  const fx = await fixture();
  await fx.store.mutate((state) => state.accountSshAuthorizations.push({ id: "523e4567-e89b-42d3-a456-426614174000", accountId: ACCOUNT, serverId: SERVER, status: "approved" }));
  let elicitations = 0;
  const result = await fx.policy.authorize({ auth, serverId: SERVER, tool: "panelavo_ssh_command", args: { sshAccountId: "523e4567-e89b-42d3-a456-426614174000", command: "id", cwd: "/srv/app" }, sensitive: true, readOnly: false, context: { elicitInput: async () => { elicitations += 1; } } });
  assert.deepEqual({ authorized: result.authorized, mode: result.mode, askUser: result.askUser }, { authorized: true, mode: "ask", askUser: true });
  assert.equal(elicitations, 0);
  assert.equal(fx.store.snapshot().appApprovals.length, 0);
});
