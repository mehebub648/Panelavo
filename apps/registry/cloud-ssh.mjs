import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isPublicIp } from "./location.mjs";

const execFileAsync = promisify(execFileCallback);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const HOST_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;
const HOST_FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{20,100}$/;
const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/i;
const REQUIRED_TOOLS = [
  "panelavo_request_cloud_ssh_authorization",
  "panelavo_get_cloud_ssh_authorization",
  "panelavo_revoke_cloud_ssh_authorization",
  "panelavo_prepare_cloud_ssh_command",
];

const legacyKey = (secret) => createHash("sha256").update("panelavo-cloud-ssh-private\0").update(secret).digest();
const currentKey = (secret) => Buffer.isBuffer(secret?.key) ? secret.key : legacyKey(secret);
const aadFor = (accountId, connection, domain, authorizationId) => Buffer.from([accountId, connection.id, connection.installationId, domain, authorizationId].join("\0"));

export function sealSshPrivateKey(privateKey, secret, binding) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", currentKey(secret), iv);
  cipher.setAAD(aadFor(binding.accountId, binding.connection, binding.domain, binding.authorizationId));
  const ciphertext = Buffer.concat([cipher.update(privateKey, "utf8"), cipher.final()]);
  return [Buffer.isBuffer(secret?.key) ? "v2" : "v1", ...(Buffer.isBuffer(secret?.key) ? [secret.id] : []), iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function openSshPrivateKey(value, secret, binding) {
  const parts = String(value).split("."), version = parts.shift(), id = version === "v2" ? parts.shift() : null;
  const [iv, tag, ciphertext, extra] = parts;
  const key = version === "v2" ? secret?.keys?.[id] : version === "v1" ? legacyKey(secret?.legacySecret ?? secret) : null;
  if (!key || extra || !iv || !tag || !ciphertext) throw new Error("Reapprove Cloud SSH before running a command.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(aadFor(binding.accountId, binding.connection, binding.domain, binding.authorizationId));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

function toolData(response) {
  if (response?.isError) throw new Error((response.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n").slice(0, 1000) || "The server refused the Cloud SSH request.");
  if (response?.resultType === "input_required") throw new Error("Approve this request on the server before continuing.");
  if (response?.structuredContent !== undefined) return response.structuredContent;
  const text = (response?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
  try { return JSON.parse(text); } catch { throw new Error("The server returned an invalid Cloud SSH response."); }
}

function availableTools(tools) {
  const names = new Set((tools ?? []).map((tool) => typeof tool === "string" ? tool : tool?.name));
  return REQUIRED_TOOLS.every((name) => names.has(name));
}

function safeAuthorization(record) {
  return {
    id: record.id,
    domain: record.domain,
    unixUser: record.unixUser,
    sshUser: record.sshUser ?? "panelavo-cloud",
    status: record.status,
    approvalUrl: record.approvalUrl ?? null,
    publicKeyFingerprint: record.publicKeyFingerprint,
    hostKeyFingerprint: record.hostKeyFingerprint ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function validateApprovalUrl(value, origin) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    return url.origin === origin && url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}

function sshFingerprint(publicKey) {
  const normalized = String(publicKey ?? "").trim().match(/^(ssh-ed25519 [A-Za-z0-9+/]+={0,2})(?: [^\r\n]+)?$/)?.[1];
  if (!normalized || !HOST_KEY.test(normalized)) return null;
  const encoded = normalized.split(" ")[1];
  try { return `SHA256:${createHash("sha256").update(Buffer.from(encoded, "base64")).digest("base64").replace(/=+$/, "")}`; }
  catch { return null; }
}

function validateRequested(value, connection, domain, expectedFingerprint) {
  const approvalUrl = validateApprovalUrl(value?.approvalUrl, connection.origin);
  if (!value || !UUID.test(value.id ?? "") || value.status !== "pending" || value.domain !== domain || !UNIX_USER.test(value.unixUser ?? "") || value.sshUser !== "panelavo-cloud" || value.publicKeyFingerprint !== expectedFingerprint || !approvalUrl) {
    throw new Error("The server returned an invalid Cloud SSH approval request.");
  }
  return { id: value.id.toLowerCase(), approvalUrl, publicKeyFingerprint: value.publicKeyFingerprint, domain, unixUser: value.unixUser, sshUser: "panelavo-cloud", status: "pending" };
}

function validateStatus(value, record) {
  if (!value || value.id !== record.id || value.domain !== record.domain || value.unixUser !== record.unixUser || !["pending", "approved", "denied", "revoked"].includes(value.status)) throw new Error("The server returned invalid Cloud SSH authorization status.");
  if (value.status !== "approved") return { status: value.status };
  const port = Number(value.port);
  if (!isPublicIp(value.serverIp) || !Number.isInteger(port) || port < 1 || port > 65535 || value.sshUser !== "panelavo-cloud" || !HOST_KEY.test(value.hostKey ?? "") || !HOST_FINGERPRINT.test(value.hostKeyFingerprint ?? "") || sshFingerprint(value.hostKey) !== value.hostKeyFingerprint) throw new Error("The server returned an invalid pinned SSH target.");
  return { status: "approved", serverIp: value.serverIp, port, sshUser: "panelavo-cloud", hostKey: value.hostKey, hostKeyFingerprint: value.hostKeyFingerprint };
}

function sitesFrom(value) {
  const rows = Array.isArray(value) ? value : value?.sites;
  if (!Array.isArray(rows)) throw new Error("The server did not return its authorized websites.");
  return rows.slice(0, 500).filter((site) => site && typeof site.domain === "string" && site.domain.length > 0 && site.domain.length <= 253).map((site) => ({ domain: site.domain, label: typeof site.label === "string" ? site.label.slice(0, 200) : site.domain }));
}

function binding(account, connection, record) {
  return { accountId: account.id, connection, domain: record.domain, authorizationId: record.id };
}

export function createCloudSshController({ store, secret, execFile = execFileAsync, temporaryRoot = tmpdir(), now = () => Date.now() }) {
  if (!(typeof secret === "string" && secret.length >= 32) && !Buffer.isBuffer(secret?.key)) throw new Error("Cloud SSH encryption secret is required");

  const ownedConnection = (account, connectionId) => {
    const connection = store.snapshot().connections.find((candidate) => candidate.id === connectionId && candidate.accountId === account.id);
    if (!connection || connection.status !== "active" || !connection.encryptedCredentials) throw new Error("Reconnect this server before using Cloud SSH.");
    return connection;
  };

  const liveSites = async (client) => sitesFrom(toolData(await client.callTool({ name: "panelavo_list_sites", arguments: {} })));

  const requireCapability = (tools) => {
    if (!availableTools(tools)) throw new Error("Cloud SSH is unavailable on this server. Update its Panelavo root broker before trying again.");
  };

  async function generateKeyPair() {
    const directory = await mkdtemp(join(temporaryRoot, "panelavo-cloud-ssh-"));
    await chmod(directory, 0o700).catch(() => {});
    const privatePath = join(directory, "id_ed25519");
    try {
      await execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "panelavo-cloud", "-f", privatePath], { windowsHide: true, shell: false, timeout: 30_000, maxBuffer: 1024 * 1024 });
      const privateKey = await readFile(privatePath, "utf8");
      const publicKey = (await readFile(`${privatePath}.pub`, "utf8")).trim();
      if (!privateKey.includes("OPENSSH PRIVATE KEY") || !/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: panelavo-cloud)?$/.test(publicKey)) throw new Error("ssh-keygen returned an invalid Ed25519 key pair.");
      return { privateKey, publicKey };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async function publicKeyForRenewal(account, connection, record) {
    if (record.publicKey && sshFingerprint(record.publicKey) === record.publicKeyFingerprint) return record.publicKey;
    const privateKey = openSshPrivateKey(record.encryptedPrivateKey, secret, binding(account, connection, record));
    const directory = await mkdtemp(join(temporaryRoot, "panelavo-cloud-ssh-renew-"));
    await chmod(directory, 0o700).catch(() => {});
    const privatePath = join(directory, "id_ed25519");
    try {
      await writeFile(privatePath, privateKey, { encoding: "utf8", mode: 0o600 });
      await chmod(privatePath, 0o600).catch(() => {});
      const result = await execFile("ssh-keygen", ["-y", "-f", privatePath], { windowsHide: true, shell: false, timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8" });
      const publicKey = String(result?.stdout ?? "").trim();
      if (sshFingerprint(publicKey) !== record.publicKeyFingerprint) throw new Error("The stored Cloud SSH key no longer matches this approval.");
      return publicKey;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async function refreshRecord(account, connection, client, record) {
    const status = validateStatus(toolData(await client.callTool({ name: "panelavo_get_cloud_ssh_authorization", arguments: { id: record.id } })), record);
    return store.mutate((state) => {
      const row = state.connections.find((candidate) => candidate.id === connection.id && candidate.accountId === account.id);
      const live = row?.cloudSshAuthorizations?.find((candidate) => candidate.id === record.id);
      if (!live) throw new Error("This Cloud SSH authorization no longer exists.");
      const at = new Date(now()).toISOString();
      if (status.status === "approved") {
        if (live.hostKeyFingerprint && live.hostKeyFingerprint !== status.hostKeyFingerprint) {
          live.status = "reapproval_required";
          live.encryptedPrivateKey = null;
          live.updatedAt = at;
          return safeAuthorization(live);
        }
        Object.assign(live, status, { approvalUrl: null, updatedAt: at });
      } else {
        live.status = status.status;
        live.updatedAt = at;
        if (["denied", "revoked"].includes(status.status)) live.encryptedPrivateKey = null;
      }
      return safeAuthorization(live);
    });
  }

  return {
    async model({ account, connection: inputConnection, client, tools }) {
      const connection = ownedConnection(account, inputConnection.id);
      if (!availableTools(tools)) return { available: false, reason: "Cloud SSH requires a newer Panelavo root broker on this server.", sites: [], authorizations: [] };
      const sites = await liveSites(client);
      const records = connection.cloudSshAuthorizations ?? [];
      const authorizations = [];
      for (const record of records.slice(0, 20)) {
        try { authorizations.push(await refreshRecord(account, connection, client, record)); }
        catch (error) { authorizations.push({ ...safeAuthorization(record), error: error.message }); }
      }
      return { available: true, reason: null, sites, authorizations };
    },

    async request({ account, connection: inputConnection, client, tools, domain }) {
      requireCapability(tools);
      const connection = ownedConnection(account, inputConnection.id);
      const sites = await liveSites(client);
      if (!sites.some((site) => site.domain === domain)) throw new Error("Choose a website available to your live server account.");
      const activeStatuses = new Set(["pending", "approved"]);
      const existing = connection.cloudSshAuthorizations ?? [];
      if (existing.some((record) => record.domain === domain && record.status === "approved")) throw new Error("This website already has a Cloud SSH authorization. Revoke it before creating another.");
      const pending = existing.find((record) => record.domain === domain && record.status === "pending");
      if (existing.filter((record) => activeStatuses.has(record.status) && record.id !== pending?.id).length >= 20) throw new Error("This server already has 20 active Cloud SSH authorizations. Revoke one before creating another.");
      const pair = pending
        ? { privateKey: openSshPrivateKey(pending.encryptedPrivateKey, secret, binding(account, connection, pending)), publicKey: await publicKeyForRenewal(account, connection, pending) }
        : await generateKeyPair();
      const requested = validateRequested(toolData(await client.callTool({
        name: "panelavo_request_cloud_ssh_authorization",
        arguments: { domain, publicKey: pair.publicKey, connectionId: connection.id, cloudAccountId: account.id, cloudUsername: account.username },
      })), connection, domain, sshFingerprint(pair.publicKey.replace(/ panelavo-cloud$/, "")));
      const record = {
        ...requested,
        publicKey: pair.publicKey,
        encryptedPrivateKey: sealSshPrivateKey(pair.privateKey, secret, { accountId: account.id, connection, domain, authorizationId: requested.id }),
        serverIp: null, port: null, hostKey: null, hostKeyFingerprint: null,
        createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
      };
      return store.mutate((state) => {
        const row = state.connections.find((candidate) => candidate.id === connection.id && candidate.accountId === account.id && candidate.status === "active" && candidate.encryptedCredentials);
        if (!row) throw new Error("The server connection changed. Reload before requesting Cloud SSH.");
        if (pending) {
          const index = (row.cloudSshAuthorizations ?? []).findIndex((candidate) => candidate.id === pending.id && candidate.status === "pending" && candidate.encryptedPrivateKey === pending.encryptedPrivateKey);
          if (index < 0 || row.cloudSshAuthorizations.some((candidate) => candidate.domain === domain && candidate.status === "approved")) throw new Error("This Cloud SSH authorization changed. Reload before renewing it.");
          row.cloudSshAuthorizations[index] = record;
          return safeAuthorization(record);
        }
        row.cloudSshAuthorizations = (row.cloudSshAuthorizations ?? []).filter((candidate) => activeStatuses.has(candidate.status));
        if (row.cloudSshAuthorizations.some((candidate) => candidate.domain === domain)) throw new Error("This website already has a Cloud SSH authorization.");
        if (row.cloudSshAuthorizations.length >= 20) throw new Error("This server already has 20 active Cloud SSH authorizations. Revoke one before creating another.");
        row.cloudSshAuthorizations.push(record);
        return safeAuthorization(record);
      });
    },

    async revoke({ account, connection: inputConnection, client, tools, authorizationId }) {
      requireCapability(tools);
      const connection = ownedConnection(account, inputConnection.id);
      const record = connection.cloudSshAuthorizations?.find((candidate) => candidate.id === authorizationId);
      if (!record) throw new Error("This Cloud SSH authorization does not belong to your server connection.");
      await client.callTool({ name: "panelavo_revoke_cloud_ssh_authorization", arguments: { id: record.id } }).then(toolData);
      await store.mutate((state) => {
        const row = state.connections.find((candidate) => candidate.id === connection.id && candidate.accountId === account.id);
        const live = row?.cloudSshAuthorizations?.find((candidate) => candidate.id === record.id);
        if (!live) throw new Error("This Cloud SSH authorization no longer exists.");
        live.status = "revoked"; live.encryptedPrivateKey = null; live.updatedAt = new Date(now()).toISOString();
      });
    },

    async revokeAll({ account, connection: inputConnection, client, tools }) {
      const connection = ownedConnection(account, inputConnection.id);
      const active = (connection.cloudSshAuthorizations ?? []).filter((record) => !["revoked", "denied"].includes(record.status));
      if (!active.length) return;
      requireCapability(tools);
      for (const record of active) await this.revoke({ account, connection, client, tools, authorizationId: record.id });
    },

    async run({ account, connection: inputConnection, client, tools, authorizationId, domain, command, cwd }) {
      requireCapability(tools);
      if (typeof command !== "string" || command.length < 1 || command.length > 4000 || command.includes("\0") || (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 512 || cwd.includes("\0")))) throw new Error("Enter a command of at most 4,000 characters and a working directory of at most 512 characters.");
      let connection = ownedConnection(account, inputConnection.id);
      let record = connection.cloudSshAuthorizations?.find((candidate) => candidate.id === authorizationId && candidate.domain === domain);
      if (!record || record.status !== "approved" || !record.encryptedPrivateKey) throw new Error("Approve Cloud SSH for this website before running a command.");
      const sites = await liveSites(client);
      if (!sites.some((site) => site.domain === record.domain)) throw new Error("Your live server account no longer has access to this website.");
      await refreshRecord(account, connection, client, record);
      connection = ownedConnection(account, inputConnection.id);
      record = connection.cloudSshAuthorizations?.find((candidate) => candidate.id === authorizationId && candidate.domain === domain);
      if (!record || record.status !== "approved" || !record.encryptedPrivateKey || !record.serverIp || !record.port || !record.hostKey) throw new Error("Cloud SSH needs fresh server approval before running a command.");
      const prepared = toolData(await client.callTool({ name: "panelavo_prepare_cloud_ssh_command", arguments: { id: record.id, command, ...(cwd ? { cwd } : {}) } }));
      const expiresAt = typeof prepared?.expiresAt === "number" ? prepared.expiresAt : Date.parse(prepared?.expiresAt);
      if (!NONCE.test(prepared?.nonce ?? "") || prepared.sshCommand !== `panelavo-cloud-v1 ${prepared.nonce}` || !Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt > now() + 120_000) throw new Error("The server returned an invalid one-use SSH command.");
      const privateKey = openSshPrivateKey(record.encryptedPrivateKey, secret, binding(account, connection, record));
      const directory = await mkdtemp(join(temporaryRoot, "panelavo-cloud-ssh-run-"));
      await chmod(directory, 0o700).catch(() => {});
      const keyPath = join(directory, "id_ed25519");
      const knownHostsPath = join(directory, "known_hosts");
      try {
        await writeFile(keyPath, privateKey, { encoding: "utf8", mode: 0o600 });
        const knownHost = record.port === 22 ? record.serverIp : `[${record.serverIp}]:${record.port}`;
        await writeFile(knownHostsPath, `${knownHost} ${record.hostKey}\n`, { encoding: "utf8", mode: 0o600 });
        await chmod(keyPath, 0o600).catch(() => {});
        await chmod(knownHostsPath, 0o600).catch(() => {});
        const args = [
          "-F", process.platform === "win32" ? "NUL" : "/dev/null",
          "-i", keyPath,
          "-o", `UserKnownHostsFile=${knownHostsPath}`,
          "-o", `GlobalKnownHostsFile=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
          "-o", "StrictHostKeyChecking=yes",
          "-o", "HostKeyAlgorithms=ssh-ed25519",
          "-o", "VerifyHostKeyDNS=no",
          "-o", "UpdateHostKeys=no",
          "-o", "IdentitiesOnly=yes",
          "-o", "IdentityAgent=none",
          "-o", "ForwardAgent=no",
          "-o", "ClearAllForwardings=yes",
          "-o", "PermitLocalCommand=no",
          "-o", "RequestTTY=no",
          "-o", "BatchMode=yes",
          "-o", "PasswordAuthentication=no",
          "-o", "KbdInteractiveAuthentication=no",
          "-o", "ConnectTimeout=15",
          "-p", String(record.port),
          "--", `${record.sshUser}@${record.serverIp}`, prepared.sshCommand,
        ];
        try {
          const result = await execFile("ssh", args, { windowsHide: true, shell: false, timeout: 120_000, maxBuffer: 1024 * 1024, encoding: "utf8" });
          return { stdout: String(result?.stdout ?? "").slice(0, 1024 * 1024), stderr: String(result?.stderr ?? "").slice(0, 1024 * 1024), exitCode: 0 };
        } catch (error) {
          if (error?.killed || error?.code === "ETIMEDOUT") throw new Error("Cloud SSH command timed out after 120 seconds.");
          if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("Cloud SSH command output exceeded 1 MiB.");
          if (Number.isInteger(error?.code)) return { stdout: String(error.stdout ?? "").slice(0, 1024 * 1024), stderr: String(error.stderr ?? "").slice(0, 1024 * 1024), exitCode: error.code };
          throw new Error("Cloud SSH could not start securely.");
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  };
}

export { REQUIRED_TOOLS };
