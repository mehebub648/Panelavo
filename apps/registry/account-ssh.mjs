import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isPublicIp } from "./location.mjs";

const execFile = promisify(execFileCallback);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USER = /^(?:root|[a-z_][a-z0-9_-]{0,31})$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;
const MAX_OUTPUT = 1024 * 1024;
const toolNames = ["panelavo_request_account_ssh_authorization", "panelavo_get_account_ssh_authorization", "panelavo_revoke_account_ssh_authorization", "panelavo_prepare_account_ssh_command"];
export function supportsAccountSsh(tools) {
  const names = new Set(tools.map((tool) => tool.name));
  return toolNames.every((name) => names.has(name));
}
const legacyKey = (secret) => createHash("sha256").update("panelavo-account-ssh-private\0").update(secret).digest();
const currentKey = (secret) => Buffer.isBuffer(secret?.key) ? secret.key : legacyKey(secret);
const aad = (record) => Buffer.from([record.accountId, record.connectionId, record.installationId, record.id, record.unixUser, record.uid, record.hostKeyFingerprint, record.publicKeyFingerprint, record.origin, record.serverIp, record.port].join("\0"));

export function accountSshFingerprint(value) {
  const normalized = String(value ?? "").trim().match(/^(ssh-ed25519 [A-Za-z0-9+/]+={0,2})(?: [^\r\n]+)?$/)?.[1];
  if (!normalized) throw new Error("The server returned an invalid Ed25519 key.");
  const blob = Buffer.from(normalized.split(" ")[1], "base64");
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.subarray(4, 15).toString("ascii") !== "ssh-ed25519" || blob.readUInt32BE(15) !== 32) throw new Error("The server returned an invalid Ed25519 key.");
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

export function sealAccountSshKey(privateKey, secret, record) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", currentKey(secret), iv);
  cipher.setAAD(aad(record));
  const bytes = Buffer.concat([cipher.update(privateKey, "utf8"), cipher.final()]);
  return [Buffer.isBuffer(secret?.key) ? "v2" : "v1", ...(Buffer.isBuffer(secret?.key) ? [secret.id] : []), iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), bytes.toString("base64url")].join(".");
}

export function openAccountSshKey(encrypted, secret, record) {
  const parts = String(encrypted).split("."), version = parts.shift(), id = version === "v2" ? parts.shift() : null;
  const [iv, tag, bytes, extra] = parts;
  const key = version === "v2" ? secret?.keys?.[id] : version === "v1" ? legacyKey(secret?.legacySecret ?? secret) : null;
  if (!key || extra || !iv || !tag || !bytes) throw new Error("Reconnect this SSH account before using it.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(aad(record));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(bytes, "base64url")), decipher.final()]).toString("utf8");
}

const safe = (record) => Object.fromEntries(["id", "connectionId", "unixUser", "uid", "isRoot", "status", "approvalUrl", "publicKeyFingerprint", "hostKeyFingerprint", "createdAt", "updatedAt"].map((name) => [name, record[name] ?? null]));
const nativeRecord = (value) => Object.fromEntries(["id", "status", "unixUser", "uid", "isRoot", "approvalUrl", "publicKeyFingerprint", "hostKey", "hostKeyFingerprint", "port"].map((name) => [name, value[name] ?? null]));
const nativeReasons = new Map([
  ["Unix account SSH authorization not found.", "The selected authorization is absent or belongs to another native identity or grant. Check the account ID and current linked identity in the native panel."],
  ["Unix account SSH is not authorized.", "The selected account failed the native approval or identity check. Inspect its status and linked identity in the native panel."],
  ["This Panelavo Cloud administration connection is no longer active.", "Renew the native administration connection in Panelavo Cloud."],
  ["A live Panelavo Cloud administration connection is required.", "Connect the native administration grant in Panelavo Cloud."],
  ["Unix account SSH requires a live Super Admin account.", "Check that the linked native account still has the Super Admin role."],
  ["The Unix account or server SSH identity changed. Reapprove this authorization.", "Verify the changed Unix account or host identity before reapproving it."]
]);
function data(response, stage = "account management") {
  if (response?.isError || response?.resultType === "input_required") {
    const messages = (response.content ?? []).filter((item) => item.type === "text").map((item) => item.text);
    const known = messages.map((message) => nativeReasons.get(message)).find(Boolean);
    const reason = known ?? (response.resultType === "input_required" ? "The native panel requested additional input." : "Inspect the native panel logs for this request.");
    throw new Error(`Native SSH ${stage} failed. ${reason}`);
  }
  if (response?.structuredContent) return response.structuredContent;
  try { return JSON.parse((response.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n")); }
  catch { throw new Error("The server returned an invalid SSH response."); }
}

export function runSshProcess(args, { signal, timeoutMs, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ stdout: "", stderr: "", exitCode: 130, timedOut: false, truncated: false, cancelled: true });
    const child = spawnProcess("ssh", args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    let bytes = 0, timedOut = false, truncated = false, cancelled = false, killTimer, settled = false;
    const stop = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref?.();
    };
    const receive = (target) => (chunk) => {
      const buffer = Buffer.from(chunk), remaining = Math.max(0, MAX_OUTPUT - bytes);
      target.push(buffer.subarray(0, remaining));
      bytes += buffer.length;
      if (bytes > MAX_OUTPUT) { truncated = true; stop(); }
    };
    child.stdout.on("data", receive(stdout)); child.stderr.on("data", receive(stderr));
    const abort = () => { cancelled = true; stop(); };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    timer.unref?.();
    const cleanup = () => { clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener("abort", abort); };
    child.on("error", () => { if (!settled) { settled = true; cleanup(); reject(new Error("SSH could not start securely.")); } });
    child.on("close", (code) => {
      if (settled) return;
      settled = true; cleanup();
      const exitCode = cancelled ? 130 : timedOut ? 124 : truncated ? 125 : Number.isInteger(code) ? code : 255;
      resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode, timedOut: timedOut || exitCode === 124, truncated: truncated || exitCode === 125, cancelled: cancelled || exitCode === 130 });
    });
  });
}

export function createAccountSshController({ store, secret, management, generateKeyPair, runProcess = runSshProcess, temporaryRoot = tmpdir(), now = () => Date.now() }) {
  if (!(typeof secret === "string" && secret.length >= 32) && !Buffer.isBuffer(secret?.key)) throw new Error("An account SSH encryption secret is required.");
  const owned = (account, connectionId) => {
    const state = store.snapshot(), liveAccount = state.accounts.find((row) => row.id === account.id && row.sessionVersion === account.sessionVersion);
    const row = state.connections.find((item) => item.id === connectionId && item.accountId === account.id && item.status === "active" && item.encryptedCredentials);
    if (!liveAccount || !row) throw new Error("Your account or server connection changed. Sign in and reconnect it.");
    return row;
  };
  const recordFor = (account, connectionId, id) => {
    const connection = owned(account, connectionId);
    const record = (store.snapshot().accountSshAuthorizations ?? []).find((item) => item.id === id && item.accountId === account.id && item.connectionId === connectionId);
    if (!record || record.installationId !== connection.installationId || record.origin !== connection.origin || record.serverIp !== connection.serverIp) throw new Error("This SSH authorization does not match the current server connection.");
    return record;
  };
  const update = (account, connectionId, id, work) => store.mutate((state) => {
    const liveAccount = state.accounts.find((row) => row.id === account.id && row.sessionVersion === account.sessionVersion);
    const connection = state.connections.find((item) => item.id === connectionId && item.accountId === account.id && item.status === "active" && item.encryptedCredentials);
    const record = state.accountSshAuthorizations.find((item) => item.id === id && item.accountId === account.id && item.connectionId === connectionId);
    if (!liveAccount || !connection || !record || record.installationId !== connection.installationId || record.origin !== connection.origin || record.serverIp !== connection.serverIp) throw new Error("This SSH connection changed.");
    work(record); record.updatedAt = new Date(now()).toISOString();
    return safe(record);
  });
  const withClient = async (account, connectionId, work) => {
    owned(account, connectionId);
    return management.withAccountClient(account.id, connectionId, async (client) => {
      if (!supportsAccountSsh((await client.listTools()).tools)) throw new Error("Update this server and renew its administration consent before connecting SSH.");
      return work(client);
    });
  };
  const validate = (value, connection, expected = {}) => {
    if (!UUID.test(value?.id ?? "") || !USER.test(value.unixUser ?? "") || !Number.isInteger(value.uid) || value.uid < 0 || value.isRoot !== (value.uid === 0) || !["pending", "approved", "denied", "revocation_pending", "revoked"].includes(value.status) || value.port !== 22 || !KEY.test(value.hostKey ?? "") || accountSshFingerprint(value.hostKey) !== value.hostKeyFingerprint) throw new Error("The server returned an invalid SSH account identity.");
    if (expected.id && (value.id !== expected.id || value.unixUser !== expected.unixUser || value.uid !== expected.uid || value.publicKeyFingerprint !== expected.publicKeyFingerprint || value.hostKeyFingerprint !== expected.hostKeyFingerprint || value.hostKey !== expected.hostKey)) throw new Error("The SSH account or pinned host key changed. Revoke and reconnect it.");
    if (value.status === "approved" && (!isPublicIp(value.serverIp) || value.serverIp !== connection.serverIp)) throw new Error("The approved SSH IP no longer matches the connected server.");
    if (value.approvalUrl) {
      const url = new URL(value.approvalUrl);
      if (url.protocol !== "https:" || url.origin !== connection.origin || url.username || url.password || !url.pathname.startsWith("/account-ssh/")) throw new Error("The server returned an invalid SSH approval link.");
    }
    return value;
  };
  const pair = generateKeyPair ?? (async () => {
    const directory = await mkdtemp(join(temporaryRoot, "panelavo-account-ssh-key-"));
    try {
      await chmod(directory, 0o700).catch(() => {});
      const path = join(directory, "id_ed25519");
      await execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "panelavo-account-ssh", "-f", path], { shell: false, windowsHide: true, timeout: 30_000, maxBuffer: MAX_OUTPUT });
      const privateKey = await readFile(path, "utf8"), publicKey = (await readFile(`${path}.pub`, "utf8")).trim();
      if (!privateKey.includes("OPENSSH PRIVATE KEY")) throw new Error("Could not generate an SSH key.");
      accountSshFingerprint(publicKey);
      return { privateKey, publicKey };
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  const controller = {
    async model({ account, connectionId }) {
      owned(account, connectionId);
      return { authorizations: (store.snapshot().accountSshAuthorizations ?? []).filter((item) => item.accountId === account.id && item.connectionId === connectionId).map(safe) };
    },
    async request({ account, connectionId, unixUser }) {
      if (!USER.test(unixUser ?? "")) throw new Error("Choose a valid Unix account.");
      const connection = owned(account, connectionId);
      if (!isPublicIp(connection.serverIp)) throw new Error("Verify the connected server's public IP before connecting SSH.");
      if ((store.snapshot().accountSshAuthorizations ?? []).some((item) => item.accountId === account.id && item.connectionId === connectionId && item.unixUser === unixUser && ["pending", "approved", "revocation_pending"].includes(item.status))) throw new Error("This SSH account already has a pending or active authorization.");
      const keys = await pair(), fingerprint = accountSshFingerprint(keys.publicKey);
      const requested = await withClient(account, connectionId, async (client) => validate(data(await client.callTool({ name: toolNames[0], arguments: { unixUser, publicKey: keys.publicKey, connectionId, cloudAccountId: account.id, cloudUsername: account.username } })), connection));
      if (requested.status !== "pending" || requested.unixUser !== unixUser || requested.publicKeyFingerprint !== fingerprint || !requested.approvalUrl) throw new Error("The server returned a mismatched SSH key request.");
      const record = { ...nativeRecord(requested), accountId: account.id, connectionId, installationId: connection.installationId, origin: connection.origin, serverIp: connection.serverIp, createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() };
      record.encryptedPrivateKey = sealAccountSshKey(keys.privateKey, secret, record);
      return store.mutate((state) => {
        const liveAccount = state.accounts.find((row) => row.id === account.id && row.sessionVersion === account.sessionVersion);
        const live = state.connections.find((item) => item.id === connectionId && item.accountId === account.id && item.status === "active" && item.encryptedCredentials);
        if (!liveAccount || !live || live.installationId !== connection.installationId || live.origin !== connection.origin || live.serverIp !== connection.serverIp) throw new Error("The server changed while preparing SSH.");
        if (state.accountSshAuthorizations.some((item) => item.accountId === account.id && item.connectionId === connectionId && item.unixUser === unixUser && ["pending", "approved", "revocation_pending"].includes(item.status))) throw new Error("This SSH account already has an authorization.");
        state.accountSshAuthorizations.push(record);
        return safe(record);
      });
    },
    async refresh({ account, connectionId, authorizationId }) {
      const connection = owned(account, connectionId), record = recordFor(account, connectionId, authorizationId);
      if (["revoked", "denied"].includes(record.status)) return safe(record);
      const current = await withClient(account, connectionId, async (client) => validate(data(await client.callTool({ name: toolNames[1], arguments: { id: record.id } }), "authorization lookup"), connection, record));
      return update(account, connectionId, record.id, (live) => {
        if (live.encryptedPrivateKey !== record.encryptedPrivateKey || ["revoked", "revocation_pending"].includes(live.status)) throw new Error("This SSH authorization changed. Revoke and reconnect it.");
        live.status = current.status;
        if (current.status !== "pending") live.approvalUrl = null;
        if (["revoked", "denied", "revocation_pending"].includes(current.status)) live.encryptedPrivateKey = null;
      });
    },
    async revoke({ account, connectionId, authorizationId }) {
      const record = recordFor(account, connectionId, authorizationId);
      // Disable Cloud use first, even if remote cleanup is unavailable.
      await update(account, connectionId, record.id, (live) => { live.status = "revocation_pending"; live.encryptedPrivateKey = null; live.approvalUrl = null; });
      try {
        const current = await withClient(account, connectionId, async (client) => data(await client.callTool({ name: toolNames[2], arguments: { id: record.id } })));
        if (current.id !== record.id || current.status !== "revoked") throw new Error("SSH key cleanup remains pending.");
        return update(account, connectionId, record.id, (live) => { live.status = "revoked"; });
      } catch { return { ...safe(record), status: "revocation_pending", approvalUrl: null, message: "Cloud use is blocked. The server key still needs verified cleanup." }; }
    },
    async revokeAll({ account, connectionId }) {
      const records = (store.snapshot().accountSshAuthorizations ?? []).filter((item) => item.accountId === account.id && item.connectionId === connectionId && !["revoked", "denied"].includes(item.status));
      const results = [];
      for (const record of records) results.push(await controller.revoke({ account, connectionId, authorizationId: record.id }));
      if (results.some((result) => result.status === "revocation_pending")) throw Object.assign(new Error("One or more forced SSH keys still need verified removal before this server can be disconnected."), { sshCleanupPending: true });
      return results;
    },
    // For a server that cannot be asked: delete the Cloud's private keys without
    // the server's confirmation. Records stay "revocation_pending" so the SSH page
    // keeps showing that the public keys may still be on that server. This only
    // deletes keys, so it must also work when the connection expired or changed.
    async abandonAll({ account, connectionId }) {
      return store.mutate((state) => {
        if (!state.accounts.some((row) => row.id === account.id && row.sessionVersion === account.sessionVersion)) throw new Error("Your account changed. Sign in again.");
        const records = (state.accountSshAuthorizations ?? []).filter((item) => item.accountId === account.id && item.connectionId === connectionId && !["revoked", "denied"].includes(item.status));
        for (const record of records) Object.assign(record, { status: "revocation_pending", encryptedPrivateKey: null, approvalUrl: null, updatedAt: new Date(now()).toISOString() });
        return records.length;
      });
    },
    async run({ account, connectionId, authorizationId, command, cwd, timeoutSeconds = 120, signal, beforeExecute }) {
      if (typeof command !== "string" || !command.length || command.length > 4000 || command.includes("\0") || (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 512 || !cwd.startsWith("/") || cwd.includes("\0"))) || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) throw new Error("Use a command of at most 4,000 characters, an absolute working directory, and a timeout of 1–300 seconds.");
      await controller.refresh({ account, connectionId, authorizationId });
      const record = recordFor(account, connectionId, authorizationId);
      if (["revoked", "revocation_pending", "denied"].includes(record.status)) throw new Error("This SSH account is no longer authorized on the server: it was revoked, denied, or belonged to an earlier connection of this server. Connect the SSH account again in Panelavo Cloud.");
      if (record.status !== "approved" || !record.encryptedPrivateKey) throw new Error("Approve this SSH account in the native panel first.");
      const prepared = await withClient(account, connectionId, async (client) => data(await client.callTool({ name: toolNames[3], arguments: { id: record.id, command, ...(cwd ? { cwd } : {}), timeoutSeconds } }), "command preparation"));
      const issuedAt = now();
      if (!NONCE.test(prepared?.nonce ?? "") || prepared.sshCommand !== `panelavo-account-ssh-v1 ${prepared.nonce}` || !Number.isSafeInteger(prepared.expiresAt) || prepared.expiresAt <= issuedAt || prepared.expiresAt > issuedAt + 120_000) throw new Error("The server returned an invalid SSH command authorization.");
      const live = recordFor(account, connectionId, authorizationId);
      if (live.status !== "approved" || live.encryptedPrivateKey !== record.encryptedPrivateKey) throw new Error("SSH authorization changed before execution.");
      const privateKey = openAccountSshKey(record.encryptedPrivateKey, secret, record);
      const directory = await mkdtemp(join(temporaryRoot, "panelavo-account-ssh-run-"));
      try {
        await chmod(directory, 0o700).catch(() => {});
        const keyPath = join(directory, "id_ed25519"), knownHosts = join(directory, "known_hosts"), nullFile = process.platform === "win32" ? "NUL" : "/dev/null";
        await writeFile(keyPath, privateKey, { mode: 0o600 });
        await writeFile(knownHosts, `${record.serverIp} ${record.hostKey}\n`, { mode: 0o600 });
        await chmod(keyPath, 0o600).catch(() => {}); await chmod(knownHosts, 0o600).catch(() => {});
        const args = ["-F", nullFile, "-i", keyPath, "-o", `UserKnownHostsFile=${knownHosts}`, "-o", `GlobalKnownHostsFile=${nullFile}`, "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "VerifyHostKeyDNS=no", "-o", "UpdateHostKeys=no", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no", "-o", "RequestTTY=no", "-o", "BatchMode=yes", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", "-o", "ConnectTimeout=15", "-p", "22", "--", `${record.unixUser}@${record.serverIp}`, prepared.sshCommand];
        await beforeExecute?.();
        const latest = recordFor(account, connectionId, authorizationId);
        if (latest.status !== "approved" || latest.encryptedPrivateKey !== record.encryptedPrivateKey) throw new Error("SSH authorization changed before execution.");
        const result = await runProcess(args, { signal, timeoutMs: (timeoutSeconds + 20) * 1000 });
        return { serverId: connectionId, sshAccountId: authorizationId, unixUser: record.unixUser, uid: record.uid, ...result };
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
  return controller;
}
