import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountFeedbackAuthorization, feedbackSchema, redactFeedback, submitFeedback } from "./feedback.mjs";
import { RegistryStore } from "./store.mjs";

const ACCOUNT = "123e4567-e89b-42d3-a456-426614174000";
const SERVER = "223e4567-e89b-42d3-a456-426614174000";
const input = { category: "limitation", title: "Missing export option", description: "There is no supported action to export this view." };
const authorize = accountFeedbackAuthorization({ accountId: ACCOUNT, sessionVersion: 2 });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-feedback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "registry.json"), store = new RegistryStore(path);
  await store.load();
  await store.mutate((state) => {
    state.accounts.push({ id: ACCOUNT, sessionVersion: 2 });
    state.connections.push({ id: SERVER, accountId: ACCOUNT, status: "reconnect_required" });
  });
  return { store, path };
}

test("old registry data gains durable report storage without losing existing records", async (t) => {
  const { store, path } = await fixture(t);
  const old = store.snapshot();
  delete old.feedbackReports;
  await writeFile(path, JSON.stringify(old));
  const migrated = new RegistryStore(path);
  await migrated.load();
  assert.deepEqual(migrated.snapshot().feedbackReports, []);
  assert.equal(migrated.snapshot().accounts[0].id, ACCOUNT);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).feedbackReports, []);
  const receipt = await submitFeedback({ store: migrated, input: { ...input, serverId: SERVER }, authorize });
  const reloaded = new RegistryStore(path);
  await reloaded.load();
  assert.equal(reloaded.snapshot().feedbackReports[0].id, receipt.reportId);
  assert.deepEqual(Object.keys(receipt).sort(), ["category", "createdAt", "duplicate", "reportId", "status"]);
});

test("reports enforce strict categories, bounded fields and current actor/server ownership", async (t) => {
  const { store } = await fixture(t);
  for (const data of [{ ...input, category: "other" }, { ...input, title: " " }, { ...input, description: "x".repeat(4001) }, { ...input, steps: "x".repeat(2001) }, { ...input, token: "forbidden" }, { ...input, toolName: "arbitrary command" }, { ...input, client: "x".repeat(101) }]) {
    assert.equal(feedbackSchema.safeParse(data).success, false);
    await assert.rejects(submitFeedback({ store, input: data, authorize }), { status: 400 });
  }
  await assert.rejects(submitFeedback({ store, input: { ...input, serverId: "323e4567-e89b-42d3-a456-426614174000" }, authorize }), { status: 403 });
  await store.mutate((state) => { state.accounts[0].sessionVersion += 1; });
  await assert.rejects(submitFeedback({ store, input, authorize }), { status: 401 });
  assert.equal(store.snapshot().feedbackReports.length, 0);
});

test("duplicates are scoped to reporter and the last day; new report rate survives reload", async (t) => {
  const { store, path } = await fixture(t);
  const now = Date.now();
  const first = await submitFeedback({ store, input, authorize, now });
  const duplicate = await submitFeedback({ store, input, authorize, now: now + 1000 });
  assert.equal(duplicate.reportId, first.reportId);
  assert.equal(duplicate.duplicate, true);
  for (let i = 1; i < 20; i++) await submitFeedback({ store, input: { ...input, title: `Observation ${i}` }, authorize, now });
  const reloaded = new RegistryStore(path);
  await reloaded.load();
  await assert.rejects(submitFeedback({ store: reloaded, input: { ...input, title: "Too many" }, authorize, now }), { status: 429 });
  assert.equal((await submitFeedback({ store: reloaded, input, authorize, now })).duplicate, true);
  const other = await submitFeedback({ store: reloaded, input, authorize: () => ({ installationId: SERVER, source: "native-panel" }), now });
  assert.notEqual(other.reportId, first.reportId);
  const later = await submitFeedback({ store: reloaded, input, authorize, now: now + 25 * 60 * 60_000 });
  assert.equal(later.duplicate, false);
});

test("common credential forms are redacted before persistence and duplicate hashing", async (t) => {
  const { store } = await fixture(t);
  const secrets = ["very-private-key-body", "my-bearer-value", "my-basic-value", "sk-proj-abcdefghijklmnop", "ghp_abcdefghijklmnop", "eyJabcd.efgh.ijkl", "url-password", "env-password", "json-token"];
  const description = '-----BEGIN OPENSSH PRIVATE KEY-----\nvery-private-key-body\n-----END OPENSSH PRIVATE KEY-----\nAuthorization: Bearer my-bearer-value\nBasic my-basic-value\nsk-proj-abcdefghijklmnop ghp_abcdefghijklmnop eyJabcd.efgh.ijkl\nhttps://user:url-password@example.com\nDB_PASSWORD="env-password"\n{"token":"json-token"}';
  const sanitized = redactFeedback(description);
  for (const secret of secrets) assert.equal(sanitized.includes(secret), false, secret);
  await submitFeedback({ store, input: { ...input, description }, authorize });
  for (const secret of secrets) assert.equal(JSON.stringify(store.snapshot().feedbackReports).includes(secret), false, secret);
});

test("redaction removes complete credential headers, every environment assignment and unfinished private keys", async (t) => {
  const { store } = await fixture(t);
  const description = 'Cookie: session=first-secret; csrf=second-secret\nSet-Cookie: session=third-secret; Path=/; HttpOnly\nAuthorization: Custom fourth-secret more-private-content\nProxy-Authorization: Custom fifth-secret\nPUBLIC_SETTING=sixth-secret\nexport ORDINARY_VAR="seventh-secret"\n-----BEGIN RSA PRIVATE KEY-----\nunfinished-eighth-secret';
  await submitFeedback({ store, input: { ...input, description }, authorize });
  const persisted = JSON.stringify(store.snapshot().feedbackReports);
  for (const secret of ["first-secret", "second-secret", "third-secret", "fourth-secret", "more-private-content", "fifth-secret", "sixth-secret", "seventh-secret", "unfinished-eighth-secret"])
    assert.equal(persisted.includes(secret), false, secret);
  assert.match(persisted, /REDACTED/);
});

test("the report inbox is bounded and lets finished reports go first", async () => {
  const state = { feedbackReports: Array.from({ length: 2_000 }, (_, index) => ({ id: String(index), reporterKey: "other", fingerprint: String(index), createdAt: new Date(0).toISOString(), status: index === 5 ? "resolved" : "received" })) };
  const store = { mutate: async (change) => change(state) };
  const submit = (title) => submitFeedback({ store, input: { category: "bug", title, description: "D" }, authorize: () => ({ installationId: "one", source: "native-panel" }) });
  await submit("first");
  assert.equal(state.feedbackReports.length, 2_000);
  assert.equal(state.feedbackReports.some((item) => item.id === "5"), false);
  assert.equal(state.feedbackReports[0].id, "0");
  await submit("second");
  assert.equal(state.feedbackReports[0].id, "1");
});
