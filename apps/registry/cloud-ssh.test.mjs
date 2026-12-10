import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RegistryStore } from "./store.mjs";
import { sanitizeConnection } from "./accounts.mjs";
import { createCloudSshController, openSshPrivateKey, REQUIRED_TOOLS, sealSshPrivateKey } from "./cloud-ssh.mjs";

const SECRET = "cloud-ssh-test-secret-that-is-at-least-32-characters";
const ACCOUNT = { id: "123e4567-e89b-42d3-a456-426614174000", username: "alice.cloud" };
const OTHER = { id: "223e4567-e89b-42d3-a456-426614174000", username: "owner" };
const CONNECTION_ID = "323e4567-e89b-42d3-a456-426614174000";
const INSTALLATION_ID = "423e4567-e89b-42d3-a456-426614174000";
const AUTHORIZATION_ID = "523e4567-e89b-42d3-a456-426614174000";
const RENEWED_AUTHORIZATION_ID = "623e4567-e89b-42d3-a456-426614174000";
const DOMAIN = "example.com";
const PANEL = "https://panel.example";
const PUBLIC_KEY_BODY = Buffer.from("test-ed25519-public-key-material").toString("base64");
const PUBLIC_KEY = `ssh-ed25519 ${PUBLIC_KEY_BODY}`;
const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\ntest-private-key-material\n-----END OPENSSH PRIVATE KEY-----\n";
const HOST_KEY_BODY = Buffer.from("test-ed25519-host-key-material").toString("base64");
const HOST_KEY = `ssh-ed25519 ${HOST_KEY_BODY}`;
const fingerprint = (key) => `SHA256:${createHash("sha256").update(Buffer.from(key.split(" ")[1], "base64")).digest("base64").replace(/=+$/, "")}`;
const PUBLIC_FINGERPRINT = fingerprint(PUBLIC_KEY);
const HOST_FINGERPRINT = fingerprint(HOST_KEY);

function toolResult(value) { return { structuredContent: value }; }

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "panelavo-cloud-ssh-test-"));
  const store = new RegistryStore(join(directory, "registry.json"));
  await store.load();
  const connection = {
    id: CONNECTION_ID, accountId: ACCOUNT.id, origin: PANEL, installationId: INSTALLATION_ID,
    status: "active", encryptedCredentials: "oauth-grant", remoteUser: { id: "local-user", username: "local", panelRole: "admin" },
  };
  await store.mutate((state) => state.connections.push(connection));
  return { directory, store, connection };
}

function mockClient(overrides = {}) {
  const calls = [];
  let requestCount = 0;
  let status = overrides.status ?? {
    id: AUTHORIZATION_ID, status: "approved", domain: DOMAIN, unixUser: "site-user",
    serverIp: "8.8.8.8", port: 2222, sshUser: "panelavo-cloud", hostKey: HOST_KEY, hostKeyFingerprint: HOST_FINGERPRINT,
  };
  return {
    calls,
    setStatus(value) { status = value; },
    async callTool(call) {
      calls.push(call);
      if (call.name === "panelavo_list_sites") return toolResult({ sites: overrides.sites ?? [{ domain: DOMAIN, label: "Example" }] });
      if (call.name === "panelavo_request_cloud_ssh_authorization") {
        const id = overrides.requestIds?.[requestCount++] ?? AUTHORIZATION_ID;
        return toolResult({
        id, approvalUrl: `${PANEL}/cloud-ssh/approve?id=${id}`,
        publicKeyFingerprint: PUBLIC_FINGERPRINT, domain: DOMAIN, unixUser: "site-user", sshUser: "panelavo-cloud", status: "pending",
        });
      }
      if (call.name === "panelavo_get_cloud_ssh_authorization") return toolResult(status);
      if (call.name === "panelavo_revoke_cloud_ssh_authorization") return toolResult({ ok: true });
      if (call.name === "panelavo_prepare_cloud_ssh_command") return toolResult({ nonce: "n".repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString(), sshCommand: `panelavo-cloud-v1 ${"n".repeat(43)}` });
      throw new Error(`Unexpected tool ${call.name}`);
    },
  };
}

function execMock(calls, inspectSsh) {
  return async (file, args, options) => {
    calls.push({ file, args, options });
    if (file === "ssh-keygen") {
      if (args[0] === "-y") {
        assert.equal(await readFile(args[args.indexOf("-f") + 1], "utf8"), PRIVATE_KEY);
        return { stdout: `${PUBLIC_KEY}\n`, stderr: "" };
      }
      const path = args[args.indexOf("-f") + 1];
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, PRIVATE_KEY, "utf8");
      await writeFile(`${path}.pub`, `${PUBLIC_KEY} panelavo-cloud\n`, "utf8");
      return { stdout: "", stderr: "" };
    }
    if (file === "ssh") {
      if (inspectSsh) await inspectSsh(args, options);
      return { stdout: "command output\n", stderr: "", exitCode: 0 };
    }
    throw new Error(`Unexpected executable ${file}`);
  };
}

async function requestAuthorization(fx, controller, client) {
  return controller.request({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, domain: DOMAIN });
}

test("private SSH keys are encrypted with the full authorization binding", async () => {
  const connection = { id: CONNECTION_ID, installationId: INSTALLATION_ID };
  const correct = { accountId: ACCOUNT.id, connection, domain: DOMAIN, authorizationId: AUTHORIZATION_ID };
  const sealed = sealSshPrivateKey(PRIVATE_KEY, SECRET, correct);
  assert.match(sealed, /^v1\./);
  assert.equal(sealed.includes("PRIVATE KEY"), false);
  assert.equal(openSshPrivateKey(sealed, SECRET, correct), PRIVATE_KEY);
  for (const wrong of [
    { ...correct, accountId: OTHER.id },
    { ...correct, connection: { ...connection, id: "623e4567-e89b-42d3-a456-426614174000" } },
    { ...correct, connection: { ...connection, installationId: "723e4567-e89b-42d3-a456-426614174000" } },
    { ...correct, domain: "other.example" },
    { ...correct, authorizationId: "823e4567-e89b-42d3-a456-426614174000" },
  ]) assert.throws(() => openSshPrivateKey(sealed, SECRET, wrong));
});

test("request generates an ephemeral Ed25519 key and stores only encrypted private material", async () => {
  const fx = await fixture();
  const executions = [];
  const client = mockClient();
  const controller = createCloudSshController({ store: fx.store, secret: SECRET, execFile: execMock(executions), temporaryRoot: fx.directory });
  const result = await requestAuthorization(fx, controller, client);
  assert.equal(result.status, "pending");
  assert.equal(result.approvalUrl, `${PANEL}/cloud-ssh/approve?id=${AUTHORIZATION_ID}`);
  const requestCall = client.calls.find((call) => call.name === "panelavo_request_cloud_ssh_authorization");
  assert.deepEqual(requestCall.arguments, { domain: DOMAIN, publicKey: `${PUBLIC_KEY} panelavo-cloud`, connectionId: CONNECTION_ID, cloudAccountId: ACCOUNT.id, cloudUsername: ACCOUNT.username });
  assert.deepEqual(executions[0].args.slice(0, 7), ["-q", "-t", "ed25519", "-N", "", "-C", "panelavo-cloud"]);
  const record = fx.store.snapshot().connections[0].cloudSshAuthorizations[0];
  assert.equal(record.publicKey, `${PUBLIC_KEY} panelavo-cloud`);
  assert.match(record.encryptedPrivateKey, /^v1\./);
  assert.equal(JSON.stringify(record).includes("PRIVATE KEY"), false);
  assert.equal(JSON.stringify(result).includes("PRIVATE KEY"), false);
  assert.equal("cloudSshAuthorizations" in sanitizeConnection(fx.store.snapshot().connections[0]), false);
  const keyDirectory = dirname(executions[0].args[executions[0].args.indexOf("-f") + 1]);
  await assert.rejects(() => access(keyDirectory), /ENOENT/, "generated plaintext key files are removed immediately");
});

test("an expired pending approval renews with the exact key and rebinds its encrypted credential", async () => {
  const fx = await fixture();
  const executions = [];
  const client = mockClient({ requestIds: [AUTHORIZATION_ID, RENEWED_AUTHORIZATION_ID] });
  const controller = createCloudSshController({ store: fx.store, secret: SECRET, execFile: execMock(executions), temporaryRoot: fx.directory });
  await requestAuthorization(fx, controller, client);
  await fx.store.mutate((state) => { delete state.connections[0].cloudSshAuthorizations[0].publicKey; });
  const oldRecord = structuredClone(fx.store.snapshot().connections[0].cloudSshAuthorizations[0]);

  const renewed = await requestAuthorization(fx, controller, client);
  assert.equal(renewed.id, RENEWED_AUTHORIZATION_ID);
  assert.equal(renewed.publicKeyFingerprint, oldRecord.publicKeyFingerprint);
  assert.equal(executions.filter((call) => call.file === "ssh-keygen" && call.args.includes("-t")).length, 1, "renewal does not generate a new key pair");
  assert.equal(executions.filter((call) => call.file === "ssh-keygen" && call.args[0] === "-y").length, 1, "legacy records derive the existing public key from the private key");
  const requestCalls = client.calls.filter((call) => call.name === "panelavo_request_cloud_ssh_authorization");
  assert.equal(fingerprint(requestCalls[1].arguments.publicKey), fingerprint(requestCalls[0].arguments.publicKey));

  const records = fx.store.snapshot().connections[0].cloudSshAuthorizations;
  assert.equal(records.length, 1);
  const renewedRecord = records[0];
  assert.equal(renewedRecord.id, RENEWED_AUTHORIZATION_ID);
  assert.equal(openSshPrivateKey(renewedRecord.encryptedPrivateKey, SECRET, { accountId: ACCOUNT.id, connection: fx.connection, domain: DOMAIN, authorizationId: RENEWED_AUTHORIZATION_ID }), PRIVATE_KEY);
  assert.throws(() => openSshPrivateKey(renewedRecord.encryptedPrivateKey, SECRET, { accountId: ACCOUNT.id, connection: fx.connection, domain: DOMAIN, authorizationId: AUTHORIZATION_ID }));
});

test("renewal never overwrites a pending credential that became approved", async () => {
  const fx = await fixture();
  const client = mockClient({ requestIds: [AUTHORIZATION_ID, RENEWED_AUTHORIZATION_ID] });
  const controller = createCloudSshController({ store: fx.store, secret: SECRET, execFile: execMock([]), temporaryRoot: fx.directory });
  await requestAuthorization(fx, controller, client);
  const oldCredential = fx.store.snapshot().connections[0].cloudSshAuthorizations[0].encryptedPrivateKey;
  const originalCall = client.callTool.bind(client);
  client.callTool = async (call) => {
    if (call.name === "panelavo_request_cloud_ssh_authorization") throw new Error("The old native request expired.");
    return originalCall(call);
  };
  await assert.rejects(() => requestAuthorization(fx, controller, client), /expired/);
  assert.equal(fx.store.snapshot().connections[0].cloudSshAuthorizations[0].encryptedPrivateKey, oldCredential);
  assert.equal(fx.store.snapshot().connections[0].cloudSshAuthorizations[0].status, "pending");

  client.callTool = async (call) => {
    if (call.name === "panelavo_request_cloud_ssh_authorization") {
      await fx.store.mutate((state) => { state.connections[0].cloudSshAuthorizations[0].status = "approved"; });
    }
    return originalCall(call);
  };
  await assert.rejects(() => requestAuthorization(fx, controller, client), /changed/);
  const record = fx.store.snapshot().connections[0].cloudSshAuthorizations[0];
  assert.equal(record.id, AUTHORIZATION_ID);
  assert.equal(record.status, "approved");
  assert.equal(record.encryptedPrivateKey, oldCredential);
});

test("one command uses only the pinned host, nonce gate, strict SSH arguments, and cleaned private files", async () => {
  const fx = await fixture();
  const client = mockClient();
  const executions = [];
  let runDirectory;
  const controller = createCloudSshController({
    store: fx.store, secret: SECRET, execFile: execMock(executions, async (args, options) => {
      assert.equal(options.timeout, 120_000);
      assert.equal(options.shell, false);
      assert.deepEqual(args.slice(0, 2), ["-F", process.platform === "win32" ? "NUL" : "/dev/null"]);
      assert.ok(args.includes("StrictHostKeyChecking=yes"));
      assert.ok(args.includes(`GlobalKnownHostsFile=${process.platform === "win32" ? "NUL" : "/dev/null"}`));
      assert.ok(args.includes("HostKeyAlgorithms=ssh-ed25519"));
      assert.ok(args.includes("VerifyHostKeyDNS=no"));
      assert.ok(args.includes("UpdateHostKeys=no"));
      assert.ok(args.includes("IdentitiesOnly=yes"));
      assert.ok(args.includes("IdentityAgent=none"));
      assert.ok(args.includes("ForwardAgent=no"));
      assert.ok(args.includes("ClearAllForwardings=yes"));
      assert.ok(args.includes("RequestTTY=no"));
      assert.ok(args.includes("BatchMode=yes"));
      assert.equal(args.includes("rm -rf /"), false, "the user command is never placed in the SSH argument vector");
      assert.deepEqual(args.slice(-3), ["--", "panelavo-cloud@8.8.8.8", `panelavo-cloud-v1 ${"n".repeat(43)}`]);
      const keyPath = args[args.indexOf("-i") + 1];
      const knownOption = args.find((value) => value.startsWith("UserKnownHostsFile="));
      const knownHostsPath = knownOption.slice("UserKnownHostsFile=".length);
      runDirectory = dirname(keyPath);
      assert.equal(await readFile(keyPath, "utf8"), PRIVATE_KEY);
      assert.equal(await readFile(knownHostsPath, "utf8"), `[8.8.8.8]:2222 ${HOST_KEY}\n`);
      if (process.platform !== "win32") {
        assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
        assert.equal((await stat(knownHostsPath)).mode & 0o777, 0o600);
      }
    }), temporaryRoot: fx.directory,
  });
  await requestAuthorization(fx, controller, client);
  let model = await controller.model({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS });
  assert.equal(model.authorizations[0].status, "approved");
  const result = await controller.run({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, authorizationId: AUTHORIZATION_ID, domain: DOMAIN, command: "rm -rf /", cwd: "/home/site-user/htdocs/example.com" });
  assert.deepEqual(result, { stdout: "command output\n", stderr: "", exitCode: 0 });
  assert.deepEqual(client.calls.find((call) => call.name === "panelavo_prepare_cloud_ssh_command").arguments, { id: AUTHORIZATION_ID, command: "rm -rf /", cwd: "/home/site-user/htdocs/example.com" });
  assert.ok(client.calls.filter((call) => call.name === "panelavo_list_sites").length >= 2, "site permission is checked again for the run");
  await assert.rejects(() => access(runDirectory), /ENOENT/, "one-command plaintext key and known_hosts files are always removed");
  model = await controller.model({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS });
  assert.equal(JSON.stringify(model).includes("PRIVATE KEY"), false);
});

test("default port pinning uses the canonical host and nonzero commands preserve bounded output", async () => {
  const fx = await fixture();
  const client = mockClient({ status: {
    id: AUTHORIZATION_ID, status: "approved", domain: DOMAIN, unixUser: "site-user",
    serverIp: "8.8.8.8", port: 22, sshUser: "panelavo-cloud", hostKey: HOST_KEY, hostKeyFingerprint: HOST_FINGERPRINT,
  } });
  let runDirectory;
  const controller = createCloudSshController({
    store: fx.store,
    secret: SECRET,
    temporaryRoot: fx.directory,
    execFile: async (file, args) => {
      if (file === "ssh-keygen") {
        const path = args[args.indexOf("-f") + 1];
        await writeFile(path, PRIVATE_KEY, "utf8");
        await writeFile(`${path}.pub`, `${PUBLIC_KEY} panelavo-cloud\n`, "utf8");
        return { stdout: "", stderr: "" };
      }
      const knownOption = args.find((value) => value.startsWith("UserKnownHostsFile="));
      const knownHostsPath = knownOption.slice("UserKnownHostsFile=".length);
      runDirectory = dirname(knownHostsPath);
      assert.equal(await readFile(knownHostsPath, "utf8"), `8.8.8.8 ${HOST_KEY}\n`);
      const error = new Error("process exited");
      error.code = 17;
      error.stdout = "partial output\n";
      error.stderr = "command failed\n";
      throw error;
    },
  });
  await requestAuthorization(fx, controller, client);
  await controller.model({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS });
  const result = await controller.run({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, authorizationId: AUTHORIZATION_ID, domain: DOMAIN, command: "false" });
  assert.deepEqual(result, { stdout: "partial output\n", stderr: "command failed\n", exitCode: 17 });
  await assert.rejects(() => access(runDirectory), /ENOENT/, "nonzero commands also remove plaintext SSH files");
});

test("ownership, live site permission, missing capability, and revocation fail closed", async () => {
  const fx = await fixture();
  const executions = [];
  const client = mockClient();
  const controller = createCloudSshController({ store: fx.store, secret: SECRET, execFile: execMock(executions), temporaryRoot: fx.directory });
  const unavailable = await controller.model({ account: ACCOUNT, connection: fx.connection, client, tools: [] });
  assert.equal(unavailable.available, false);
  assert.match(unavailable.reason, /root broker/i);
  assert.equal(client.calls.length, 0, "missing capability never falls back to an ordinary SSH key");
  await assert.rejects(() => controller.request({ account: ACCOUNT, connection: fx.connection, client, tools: [], domain: DOMAIN }), /unavailable/i);
  assert.equal(executions.length, 0);

  await assert.rejects(() => controller.request({ account: OTHER, connection: fx.connection, client, tools: REQUIRED_TOOLS, domain: DOMAIN }), /Reconnect/);
  assert.equal(client.calls.length, 0, "another account cannot reach the remote authorization tool");
  const noSiteClient = mockClient({ sites: [{ domain: "other.example" }] });
  await assert.rejects(() => controller.request({ account: ACCOUNT, connection: fx.connection, client: noSiteClient, tools: REQUIRED_TOOLS, domain: DOMAIN }), /live server account/i);

  await requestAuthorization(fx, controller, client);
  await assert.rejects(() => controller.run({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, authorizationId: AUTHORIZATION_ID, domain: DOMAIN, command: "x".repeat(4001) }), /4,000/);
  await assert.rejects(() => controller.run({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, authorizationId: AUTHORIZATION_ID, domain: DOMAIN, command: "pwd", cwd: "x".repeat(513) }), /512/);
  await controller.revoke({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, authorizationId: AUTHORIZATION_ID });
  const record = fx.store.snapshot().connections[0].cloudSshAuthorizations[0];
  assert.equal(record.status, "revoked");
  assert.equal(record.encryptedPrivateKey, null);
  assert.deepEqual(client.calls.find((call) => call.name === "panelavo_revoke_cloud_ssh_authorization").arguments, { id: AUTHORIZATION_ID });
  await assert.rejects(() => controller.run({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS, authorizationId: AUTHORIZATION_ID, domain: DOMAIN, command: "pwd" }), /Approve Cloud SSH/);
});

test("inactive authorization records do not exhaust the active limit", async () => {
  const fx = await fixture();
  await fx.store.mutate((state) => {
    state.connections[0].cloudSshAuthorizations = Array.from({ length: 20 }, (_, index) => ({
      id: `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
      domain: `old-${index}.example.com`, status: index % 2 ? "revoked" : "denied", encryptedPrivateKey: null,
    }));
  });
  const client = mockClient();
  const controller = createCloudSshController({ store: fx.store, secret: SECRET, execFile: execMock([]), temporaryRoot: fx.directory });
  await requestAuthorization(fx, controller, client);
  const records = fx.store.snapshot().connections[0].cloudSshAuthorizations;
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "pending");
});

test("a changed host key destroys the stored private key and requires reapproval", async () => {
  const fx = await fixture();
  const client = mockClient();
  const controller = createCloudSshController({ store: fx.store, secret: SECRET, execFile: execMock([]), temporaryRoot: fx.directory });
  await requestAuthorization(fx, controller, client);
  await controller.model({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS });
  const changedKey = `ssh-ed25519 ${Buffer.from("changed-host-key-material").toString("base64")}`;
  client.setStatus({ id: AUTHORIZATION_ID, status: "approved", domain: DOMAIN, unixUser: "site-user", serverIp: "8.8.8.8", port: 2222, sshUser: "panelavo-cloud", hostKey: changedKey, hostKeyFingerprint: fingerprint(changedKey) });
  const model = await controller.model({ account: ACCOUNT, connection: fx.connection, client, tools: REQUIRED_TOOLS });
  assert.equal(model.authorizations[0].status, "reapproval_required");
  assert.equal(fx.store.snapshot().connections[0].cloudSshAuthorizations[0].encryptedPrivateKey, null);
});
