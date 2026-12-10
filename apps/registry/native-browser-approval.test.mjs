import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RegistryStore } from "./store.mjs";
import { createAccessPolicy } from "./access-policy.mjs";
import { createNativeBrowserApprovals } from "./native-browser-approval.mjs";
import { renderNativeApproval } from "./views.mjs";

const ACCOUNT = "123e4567-e89b-42d3-a456-426614174000", SERVER = "323e4567-e89b-42d3-a456-426614174000", GRANT = "423e4567-e89b-42d3-a456-426614174000";
const auth = { accountId: ACCOUNT, clientId: "test-client", grantId: GRANT, credentialId: "credential-one", sessionVersion: 0 };
const remoteBinding = { actorId: "native-user", credentialFingerprint: "a".repeat(64) };
const values = { serverId: SERVER, tool: "panelavo_manage_site_section", arguments: { domain: "example.com", section: "security", operation: { action: "basic-auth", active: true, username: "private-login", password: "private-password" } } };

function nativeResponse({ phrase, expiresAt = Date.now() + 120_000 } = {}) {
  return { requestState: `v1.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000), p: { expiresAt } })).toString("base64url")}.test-native-signature`, inputRequests: { panelavo_confirmation: { method: "elicitation/create", params: { mode: "form", message: "Confirm private-password", requestedSchema: { type: "object", properties: { confirm: { type: "boolean" }, ...(phrase ? { confirmation: { type: "string", title: `Type ${phrase} exactly` } } : {}) }, required: phrase ? ["confirm", "confirmation"] : ["confirm"] } } } } };
}
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "native-browser-approval-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dataPath = join(directory, "registry.json"), store = new RegistryStore(dataPath);
  await store.load();
  await store.mutate(state => {
    state.accounts.push({ id: ACCOUNT, sessionVersion: 0 });
    state.connections.push({ id: SERVER, accountId: ACCOUNT, status: "active", encryptedCredentials: "private-delegation", remoteUser: { id: remoteBinding.actorId }, serverIp: "203.0.113.7", label: "Test" });
    state.pluginGrants.push({ id: GRANT, accountId: ACCOUNT, clientId: auth.clientId, sessionVersion: 0, expiresAt: Date.now() + 600_000 });
    state.pluginAccessTokens.push({ id: auth.credentialId, grantId: GRANT, accountId: ACCOUNT, clientId: auth.clientId, sessionVersion: 0, expiresAt: Date.now() + 600_000 });
    state.appPolicies.push({ accountId: ACCOUNT, serverId: SERVER, tool: "$write", mode: "allow" });
  });
  const accessPolicy = createAccessPolicy({ store, origin: "https://panelavo.cloud", secret: "test-secret-that-is-long-enough-for-approval" });
  const controller = createNativeBrowserApprovals({ store, accessPolicy, origin: "https://panelavo.cloud", secret: "test-secret-that-is-long-enough-for-approval" });
  const permission = await accessPolicy.authorize({ auth, serverId: SERVER, tool: values.tool, args: values.arguments, readOnly: false });
  const response = nativeResponse(options);
  const pending = await controller.create({ auth, values, permission, remoteBinding, response });
  const opaque = new URL(pending.approvalUrl).pathname.split("/").at(-1);
  const approve = extra => controller.decide({ accountId: ACCOUNT, opaque, decision: "approve", confirm: "yes", ...extra });
  const resume = extra => controller.consume({ auth, values, approvalId: pending.approvalId, remoteBinding, ...extra });
  return { store, controller, accessPolicy, dataPath, pending, opaque, approve, resume, response };
}

test("browser native approval is separate, encrypted, redacted and recorded only by an explicit decision", async t => {
  const fx = await fixture(t);
  assert.equal(fx.pending.approvalPurpose, "native-confirmation");
  assert.match(fx.pending.approvalUrl, /^https:\/\/panelavo\.cloud\/chatgpt\/native-approvals\/[\w-]{32}$/);
  const before = fx.store.snapshot();
  const review = await fx.controller.get({ accountId: ACCOUNT, opaque: fx.opaque });
  assert.deepEqual(fx.store.snapshot(), before, "opening or reloading the link never approves");
  assert.equal(await fx.controller.get({ accountId: "other", opaque: fx.opaque }), null);
  await assert.rejects(fx.resume(), { nativeConfirmationStatus: "pending", executionStatus: "not_resubmitted" });
  assert.equal(await fx.approve({ confirm: undefined }), false);
  const rendered = renderNativeApproval({ account: { username: "Test" }, csrf: "test-csrf", opaque: fx.opaque, approval: review });
  for (const content of [await readFile(fx.dataPath, "utf8"), JSON.stringify(fx.pending), JSON.stringify(review), rendered]) {
    assert.doesNotMatch(content, /private-password|private-login|test-native-signature/);
  }
  assert.match(rendered, /name="confirm" value="yes" required/);
  assert.equal(await fx.approve(), true);
  assert.equal(await fx.approve(), false);
  const resumed = await fx.resume();
  assert.equal(resumed.nativeState, fx.response.requestState);
  assert.deepEqual(resumed.inputResponses, { panelavo_confirmation: { action: "accept", content: { confirm: true } } });
  await assert.rejects(fx.resume(), { nativeConfirmationStatus: "already_used", executionStatus: "not_resubmitted" });
  assert.equal(fx.store.snapshot().nativeConfirmations[0].encryptedPayload, undefined);
  assert.equal(fx.store.snapshot().appApprovals.length, 0, "Cloud policy approvals are not native approvals");
});

test("typed phrase is entered by the human and concurrent resumes consume at most once", async t => {
  const fx = await fixture(t, { phrase: "example.com" });
  assert.equal(await fx.approve({ confirmation: "wrong.example" }), false);
  assert.equal(await fx.approve({ confirmation: "example.com" }), true);
  const outcomes = await Promise.allSettled([fx.resume(), fx.resume()]);
  assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(item => item.status === "fulfilled").value.inputResponses.panelavo_confirmation.content.confirmation, "example.com");
});

test("decline and cancel are terminal and never become a fresh approval automatically", async t => {
  for (const decision of ["deny", "cancel"]) {
    const fx = await fixture(t);
    assert.equal(await fx.controller.decide({ accountId: ACCOUNT, opaque: fx.opaque, decision }), true);
    assert.equal(await fx.approve(), false);
    await assert.rejects(fx.resume(), { nativeConfirmationStatus: decision === "deny" ? "declined" : "cancelled" });
    const rows = fx.store.snapshot().nativeConfirmations;
    assert.equal(rows.length, 1); assert.equal(rows[0].encryptedPayload, undefined);
  }
});

test("changed arguments, app identity, native credential and native actor cannot use an approval", async t => {
  const fx = await fixture(t); await fx.approve();
  for (const extra of [
    { values: { ...values, arguments: { ...values.arguments, operation: { ...values.arguments.operation, password: "replacement-secret" } } } },
    ...["accountId", "clientId", "grantId", "credentialId", "sessionVersion"].map(key => ({ auth: { ...auth, [key]: key === "sessionVersion" ? 1 : "different" } })),
    { remoteBinding: { ...remoteBinding, credentialFingerprint: "b".repeat(64) } },
    { remoteBinding: { ...remoteBinding, actorId: "other-native-user" } },
  ]) await assert.rejects(fx.resume(extra), error => ["request_changed", "unavailable"].includes(error.nativeConfirmationStatus));
  assert.equal(fx.store.snapshot().nativeConfirmations[0].status, "approved");
});

test("revocation and policy changes after browser approval fail closed", async t => {
  for (const change of [
    state => { state.pluginAccessTokens[0].revokedAt = Date.now(); },
    state => { state.pluginGrants[0].revokedAt = Date.now(); },
    state => { state.accounts[0].sessionVersion++; },
    state => { state.connections[0].status = "disconnected"; },
    state => { state.connections[0].remoteUser.id = "other"; },
    state => { state.appPolicies[0].mode = "block"; },
    state => { state.appPolicies[0].mode = "ask"; },
  ]) {
    const fx = await fixture(t); await fx.approve(); await fx.store.mutate(change);
    await assert.rejects(fx.resume());
    assert.equal(await fx.controller.get({ accountId: ACCOUNT, opaque: fx.opaque }), null);
  }
});

test("browser deadline is no later than native expiry and cannot be extended by a decision", async t => {
  const expiresAt = Date.now() + 30_000, fx = await fixture(t, { expiresAt });
  assert.ok(fx.pending.expiresAt <= expiresAt);
  await fx.approve();
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt + 1 }); t.after(() => t.mock.timers.reset());
  await assert.rejects(fx.resume(), { nativeConfirmationStatus: "expired", executionStatus: "not_resubmitted" });
  assert.equal(await fx.approve(), false);
});

test("unsupported native forms and altered encrypted state cannot be approved", async t => {
  const fx = await fixture(t);
  await fx.store.mutate(state => { state.nativeConfirmations[0].encryptedPayload += "x"; });
  assert.equal(await fx.controller.get({ accountId: ACCOUNT, opaque: fx.opaque }), null);
  await assert.rejects(fx.approve());
  const permission = await fx.accessPolicy.authorize({ auth, serverId: SERVER, tool: values.tool, args: values.arguments, readOnly: false });
  for (const response of [{ ...nativeResponse(), requestState: "bad" }, { ...nativeResponse(), inputRequests: { x: { method: "elicitation/create", params: { mode: "url" } } } }]) {
    await assert.rejects(fx.controller.create({ auth, values, permission, response, remoteBinding }), /unavailable/);
  }
});
