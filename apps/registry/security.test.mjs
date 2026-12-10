import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRegistryKeyring } from "./keyring.mjs";
import { openCredentials, sealCredentials } from "./cloud-management.mjs";
import { openAccountSshKey, sealAccountSshKey } from "./account-ssh.mjs";
import { createMfaSetup, createRecoveryCodes, totp, verifyMfaCode } from "./mfa.mjs";

const legacy = "legacy-session-secret-with-at-least-32-characters";

test("authenticator generation matches the RFC 6238 SHA-1 vectors", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]])
    assert.equal(totp(secret, seconds * 1000), code);
});

test("versioned registry keys are independent and preserve legacy delegated credentials", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-keyring-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "registry.keys.json");
  const keys = await loadRegistryKeyring(path, legacy);
  assert.equal(new Set([keys.delegation.key.toString("hex"), keys.cloudSsh.key.toString("hex"), keys.accountSsh.key.toString("hex"), keys.mfa.key.toString("hex")]).size, 4);
  const legacyCiphertext = sealCredentials({ refreshToken: "preserve-me" }, legacy);
  assert.deepEqual(openCredentials(legacyCiphertext, keys.delegation), { refreshToken: "preserve-me" });
  const migrated = sealCredentials(openCredentials(legacyCiphertext, keys.delegation), keys.delegation);
  assert.match(migrated, /^v2\.k1\./);
  assert.deepEqual(openCredentials(migrated, keys.delegation), { refreshToken: "preserve-me" });
  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.version, 1);
  assert.equal(Object.keys(persisted.keys).length, 4);
});

test("Account SSH legacy keys migrate without changing their authenticated binding", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-keyring-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = await loadRegistryKeyring(join(directory, "keys.json"), legacy);
  const record = { accountId: "account", connectionId: "connection", installationId: "installation", id: "authorization", unixUser: "root", uid: 0, hostKeyFingerprint: "SHA256:host", publicKeyFingerprint: "SHA256:public", origin: "https://panel.example", serverIp: "203.0.113.10", port: 22 };
  const old = sealAccountSshKey("private-key", legacy, record);
  assert.equal(openAccountSshKey(old, keys.accountSsh, record), "private-key");
  const migrated = sealAccountSshKey(openAccountSshKey(old, keys.accountSsh, record), keys.accountSsh, record);
  assert.match(migrated, /^v2\.k1\./);
  assert.equal(openAccountSshKey(migrated, keys.accountSsh, record), "private-key");
  assert.throws(() => openAccountSshKey(migrated, keys.accountSsh, { ...record, uid: 1 }));
});

test("MFA accepts current TOTP and consumes only opaque versioned recovery hashes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-keyring-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = await loadRegistryKeyring(join(directory, "keys.json"), legacy);
  const account = { id: "account-id", username: "alice" };
  const setup = createMfaSetup(keys.mfa, account.id, account.username, "https://panelavo.cloud");
  const recovery = createRecoveryCodes(keys.mfa);
  account.mfa = { encryptedSecret: setup.encryptedSecret, recoveryCodeHashes: recovery.hashes };
  assert.deepEqual(verifyMfaCode(account, totp(setup.secret), keys.mfa), { type: "totp" });
  assert.deepEqual(verifyMfaCode(account, recovery.codes[0], keys.mfa), { type: "recovery", hash: recovery.hashes[0] });
  assert.doesNotMatch(JSON.stringify(account), new RegExp(recovery.codes[0]));
  assert.equal(verifyMfaCode(account, "00000-00000", keys.mfa), null);
});

test("missing keys never generate replacements when encrypted records already exist", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-keyring-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "missing.keys.json");
  await assert.rejects(loadRegistryKeyring(path, legacy, { allowCreate: false }), /Restore the original keyring/);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});
