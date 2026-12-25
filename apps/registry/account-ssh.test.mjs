import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFile, stat } from "node:fs/promises";
import { accountSshFingerprint, createAccountSshController, openAccountSshKey, runSshProcess, sealAccountSshKey } from "./account-ssh.mjs";

const ACCOUNT = "123e4567-e89b-42d3-a456-426614174000", SERVER = "223e4567-e89b-42d3-a456-426614174000", AUTH = "323e4567-e89b-42d3-a456-426614174000";
const SECRET = "account-ssh-unit-secret-at-least-32-characters";
const PRIVATE = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-secret\n-----END OPENSSH PRIVATE KEY-----";
function publicKey(fill) {
  const blob = Buffer.alloc(51, fill); blob.writeUInt32BE(11, 0); blob.write("ssh-ed25519", 4); blob.writeUInt32BE(32, 15);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}
const PUBLIC = publicKey(7), HOST = publicKey(9);
function fixture() {
  const account = { id: ACCOUNT, username: "owner", sessionVersion: 1 };
  const connection = { id: SERVER, accountId: ACCOUNT, status: "active", installationId: "installation", origin: "https://panel.example", serverIp: "91.108.104.57", encryptedCredentials: "sealed" };
  const state = { accounts: [account], connections: [connection], accountSshAuthorizations: [] };
  const store = { snapshot: () => structuredClone(state), async mutate(work) { const draft = structuredClone(state), result = await work(draft); Object.assign(state, draft); return result; } };
  const calls = [], runs = [], options = { status: "pending", uid: 0, host: HOST, offline: false, expiresAt: () => Date.now() + 60_000, afterCall: null };
  const native = () => ({ id: AUTH, status: options.status, unixUser: "root", uid: options.uid, isRoot: options.uid === 0, publicKeyFingerprint: accountSshFingerprint(PUBLIC), hostKey: options.host, hostKeyFingerprint: accountSshFingerprint(options.host), port: 22, serverIp: connection.serverIp, approvalUrl: "https://panel.example/account-ssh/continue?id=opaque", sensitiveRemoteField: "must-not-persist" });
  const management = { async withAccountClient(accountId, connectionId, work) {
    assert.equal(accountId, ACCOUNT); assert.equal(connectionId, SERVER);
    if (options.offline) throw new Error("offline");
    return work({ async listTools() { return { tools: ["request_account_ssh_authorization", "get_account_ssh_authorization", "revoke_account_ssh_authorization", "prepare_account_ssh_command"].map((name) => ({ name: `panelavo_${name}` })) }; }, async callTool(request) {
      calls.push(request);
      options.afterCall?.(request);
      if (options.failure?.tool === request.name) return { isError: true, content: [{ type: "text", text: options.failure.message }] };
      if (request.name === "panelavo_prepare_account_ssh_command") return { structuredContent: { nonce: "n".repeat(43), expiresAt: options.expiresAt(), sshCommand: `panelavo-account-ssh-v1 ${"n".repeat(43)}` } };
      if (request.name === "panelavo_revoke_account_ssh_authorization") return { structuredContent: { ...native(), status: "revoked" } };
      return { structuredContent: native() };
    } });
  } };
  const controller = createAccountSshController({ store, secret: SECRET, management, generateKeyPair: async () => ({ privateKey: PRIVATE, publicKey: PUBLIC }), runProcess: async (args, runOptions) => {
    const path = args[args.indexOf("-i") + 1];
    assert.equal(await readFile(path, "utf8"), PRIVATE);
    runs.push({ args, runOptions, path });
    return { stdout: "0\nroot\n", stderr: "", exitCode: 0, timedOut: false, truncated: false, cancelled: false };
  } });
  return { account, connection, state, store, options, calls, runs, controller };
}

test("account SSH private keys are authenticated to the exact account, UID, host and connection", () => {
  const record = { accountId: ACCOUNT, connectionId: SERVER, installationId: "installation", id: AUTH, unixUser: "root", uid: 0, hostKeyFingerprint: "host", publicKeyFingerprint: "public", origin: "https://panel.example", serverIp: "91.108.104.57", port: 22 };
  const sealed = sealAccountSshKey(PRIVATE, SECRET, record);
  assert.equal(openAccountSshKey(sealed, SECRET, record), PRIVATE);
  for (const field of ["accountId", "connectionId", "installationId", "id", "unixUser", "uid", "hostKeyFingerprint", "publicKeyFingerprint", "origin", "serverIp", "port"]) assert.throws(() => openAccountSshKey(sealed, SECRET, { ...record, [field]: `other-${record[field]}` }));
  assert.throws(() => openAccountSshKey(sealed, `${SECRET}other`, record));
  assert.equal(sealed.includes("fixture-secret"), false);
});

test("enrollment returns safe pending metadata and preserves the dedicated private key encrypted", async () => {
  const fx = fixture();
  const result = await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" });
  assert.equal(result.status, "pending"); assert.equal(result.uid, 0);
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
  assert.equal(result.encryptedPrivateKey, undefined);
  const record = fx.state.accountSshAuthorizations[0];
  assert.equal(record.sensitiveRemoteField, undefined);
  assert.equal(openAccountSshKey(record.encryptedPrivateKey, SECRET, record), PRIVATE);
  await assert.rejects(fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }), /already/);
  await assert.rejects(fx.controller.model({ account: { ...fx.account, id: "other" }, connectionId: SERVER }), /changed/);
});

test("approved root commands use pinned noninteractive SSH and clean temporary private files", async () => {
  const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
  fx.state.accountSshAuthorizations.unshift({ ...fx.state.accountSshAuthorizations[0], id: SERVER, status: "revoked", encryptedPrivateKey: null });
  const result = await fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id -u; id -un", cwd: "/root", timeoutSeconds: 60 });
  assert.equal(result.uid, 0); assert.equal(result.exitCode, 0);
  assert.deepEqual(fx.calls.slice(-2).map((call) => call.arguments.id), [AUTH, AUTH]);
  assert.equal(fx.runs.length, 1);
  const run = fx.runs[0];
  assert.ok(run.args.includes("StrictHostKeyChecking=yes")); assert.ok(run.args.includes("RequestTTY=no")); assert.ok(run.args.includes("ForwardAgent=no"));
  assert.equal(run.args.at(-2), "root@91.108.104.57"); assert.match(run.args.at(-1), /^panelavo-account-ssh-v1 [A-Za-z0-9_-]{43}$/);
  assert.equal(run.args.join(" ").includes("id -u"), false);
  await assert.rejects(stat(run.path), { code: "ENOENT" });
});

test("native refusal identifies the failed stage and withholds unrecognized remote text", async () => {
  const fx = fixture();
  await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" });
  fx.options.status = "approved";
  const run = () => fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id" });
  fx.options.failure = { tool: "panelavo_get_account_ssh_authorization", message: "Unix account SSH authorization not found." };
  await assert.rejects(run, /authorization lookup failed.*linked identity/);
  fx.options.failure = { tool: "panelavo_prepare_account_ssh_command", message: "private remote diagnostic" };
  await assert.rejects(run, { message: "Native SSH command preparation failed. Inspect the native panel logs for this request." });
  assert.equal(fx.runs.length, 0);
});

test("an authorization the server retired is dropped and explained, not run", async () => {
  const fx = fixture();
  await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" });
  fx.options.status = "revoked";
  await assert.rejects(fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id" }), /no longer authorized.*Connect the SSH account again/);
  assert.equal(fx.state.accountSshAuthorizations[0].status, "revoked");
  assert.equal(fx.state.accountSshAuthorizations[0].encryptedPrivateKey, null);
  assert.equal(fx.runs.length, 0);
  fx.options.status = "pending";
  await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" });
});

test("changed UID, host key, IP, and local account session block execution before SSH", async () => {
  for (const change of ["uid", "host", "ip", "session"]) {
    const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
    if (change === "uid") fx.options.uid = 1000;
    if (change === "host") fx.options.host = publicKey(12);
    if (change === "ip") fx.state.connections[0].serverIp = "31.220.60.201";
    if (change === "session") fx.state.accounts[0].sessionVersion++;
    await assert.rejects(fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id" }));
    assert.equal(fx.runs.length, 0);
  }
});

test("offline revocation blocks Cloud use and erases usable key material while retaining cleanup status", async () => {
  const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
  await fx.controller.refresh({ account: fx.account, connectionId: SERVER, authorizationId: AUTH }); fx.options.offline = true;
  const result = await fx.controller.revoke({ account: fx.account, connectionId: SERVER, authorizationId: AUTH });
  assert.equal(result.status, "revocation_pending"); assert.equal(fx.state.accountSshAuthorizations[0].encryptedPrivateKey, null);
  fx.options.offline = false;
  await assert.rejects(fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id" }));
  assert.equal(fx.runs.length, 0);
  const cleaned = await fx.controller.revoke({ account: fx.account, connectionId: SERVER, authorizationId: AUTH }); assert.equal(cleaned.status, "revoked");
});

test("server disconnect remains blocked until every forced key is removed", async () => {
  const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
  await fx.controller.refresh({ account: fx.account, connectionId: SERVER, authorizationId: AUTH }); fx.options.offline = true;
  await assert.rejects(fx.controller.revokeAll({ account: fx.account, connectionId: SERVER }), /forced SSH keys/);
  assert.equal(fx.state.accountSshAuthorizations[0].status, "revocation_pending");
  assert.equal(fx.state.connections[0].status, "active");
});

test("abandoning an unreachable server's keys erases them without contacting it", async () => {
  const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
  await fx.controller.refresh({ account: fx.account, connectionId: SERVER, authorizationId: AUTH }); fx.options.offline = true;
  assert.equal(await fx.controller.abandonAll({ account: fx.account, connectionId: SERVER }), 1);
  const record = fx.state.accountSshAuthorizations[0];
  assert.equal(record.status, "revocation_pending");
  assert.equal(record.encryptedPrivateKey, null);
  assert.equal(record.approvalUrl, null);
  assert.equal(fx.runs.length, 0);
});

test("keys of an expired or changed connection can still be abandoned, but only by their own account", async () => {
  for (const change of [{ status: "reauthorize" }, { serverIp: "31.220.60.201" }, { installationId: "reinstalled" }]) {
    const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" });
    Object.assign(fx.state.connections[0], change);
    await assert.rejects(fx.controller.abandonAll({ account: { ...fx.account, sessionVersion: 2 }, connectionId: SERVER }), /account changed/);
    assert.equal(await fx.controller.abandonAll({ account: { ...fx.account }, connectionId: ACCOUNT }), 0);
    assert.ok(fx.state.accountSshAuthorizations[0].encryptedPrivateKey);
    assert.equal(await fx.controller.abandonAll({ account: fx.account, connectionId: SERVER }), 1);
    assert.equal(fx.state.accountSshAuthorizations[0].status, "revocation_pending");
    assert.equal(fx.state.accountSshAuthorizations[0].encryptedPrivateKey, null);
  }
});

test("account session changes during a native request cannot persist SSH key material", async () => {
  const fx = fixture(); fx.options.afterCall = (request) => { if (request.name === "panelavo_request_account_ssh_authorization") fx.state.accounts[0] = { ...fx.state.accounts[0], sessionVersion: fx.state.accounts[0].sessionVersion + 1 }; };
  await assert.rejects(fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }), /server changed/);
  assert.equal(fx.state.accountSshAuthorizations.length, 0);
});

test("invalid command bounds cannot prepare or execute SSH", async () => {
  const fx = fixture();
  for (const values of [{ command: "\0id" }, { command: "x".repeat(4001) }, { command: "id", cwd: "relative" }, { command: "id", timeoutSeconds: 301 }]) await assert.rejects(fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, ...values }));
  assert.equal(fx.calls.length, 0);
});

test("an app policy revoked during SSH preparation prevents spawning the command", async () => {
  const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
  await assert.rejects(fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id", beforeExecute: async () => { throw new Error("The app policy changed."); } }), /policy changed/);
  assert.ok(fx.calls.some((call) => call.name === "panelavo_prepare_account_ssh_command"));
  assert.equal(fx.runs.length, 0);
});

test("command authorization expiry must be the native numeric timestamp", async () => {
  const fx = fixture(); await fx.controller.request({ account: fx.account, connectionId: SERVER, unixUser: "root" }); fx.options.status = "approved";
  fx.options.expiresAt = () => new Date(Date.now() + 60_000).toISOString();
  await assert.rejects(fx.controller.run({ account: fx.account, connectionId: SERVER, authorizationId: AUTH, command: "id" }), /invalid SSH command authorization/);
  assert.equal(fx.runs.length, 0);
});

test("SSH runner distinguishes cancellation, output limits, and remote exit status", async () => {
  for (const mode of ["cancel", "output", "exit"]) {
    const abort = new AbortController();
    const spawnProcess = () => {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { queueMicrotask(() => child.emit("close", null)); return true; };
      queueMicrotask(() => { if (mode === "cancel") abort.abort(); else if (mode === "output") child.stdout.write(Buffer.alloc(1024 * 1024 + 1)); else { child.stderr.write("denied"); child.emit("close", 42); } });
      return child;
    };
    const result = await runSshProcess([], { signal: abort.signal, timeoutMs: 1000, spawnProcess });
    assert.equal(result.exitCode, mode === "cancel" ? 130 : mode === "output" ? 125 : 42);
    assert.equal(result.cancelled, mode === "cancel"); assert.equal(result.truncated, mode === "output");
    assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 1024 * 1024);
  }
});
