import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import {
  constants,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const metadata = [
  "panel-settings.json",
  "panel-address.json",
  "panel-roles.json",
  "site-roots.json",
  "site-labels.json",
  "site-types.json",
  "site-meta.json",
  "backup-schedules.json",
  "backup-destinations.enc",
  "deploy-hooks.json",
  "deployment-settings.json",
  "notification-settings.enc",
  "cloudflare-credentials.enc",
  "monitoring.json",
];
const allowed = new Set([
  ".env.local",
  ...metadata.map((name) => `.data/${name}`),
]);
const maximumBytes = 32 * 1024 * 1024;
function checkPassphrase(passphrase) {
  if (
    typeof passphrase !== "string" ||
    passphrase.length < 16 ||
    passphrase.length > 512
  )
    throw new Error("Use a recovery passphrase between 16 and 512 characters.");
}
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
async function regularFile(path) {
  let handle;
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink())
      throw new Error("Panel state contains an unsupported or oversized file.");
    handle = await open(
      path,
      constants.O_RDONLY |
        (process.platform === "linux" ? constants.O_NOFOLLOW : 0),
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximumBytes)
      throw new Error("Panel state contains an unsupported or oversized file.");
    return await handle.readFile();
  } catch (error) {
    if (error.code === "ELOOP")
      throw new Error("Panel state contains an unsupported or oversized file.");
    throw error;
  } finally {
    await handle?.close();
  }
}
export async function exportPanelState(
  root,
  passphrase,
  dataDirectory = join(root, ".data"),
) {
  checkPassphrase(passphrase);
  const version = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ).version;
  const files = [];
  for (const name of allowed) {
    let bytes;
    try {
      bytes = await regularFile(
        name === ".env.local"
          ? join(root, name)
          : join(dataDirectory, name.slice(6)),
      );
    } catch (error) {
      if (error.code === "ENOENT" && name !== ".env.local") continue;
      throw error;
    }
    files.push({ name, sha256: digest(bytes), data: bytes.toString("base64") });
  }
  const payload = Buffer.from(
    JSON.stringify({
      format: 1,
      version,
      createdAt: new Date().toISOString(),
      files,
    }),
  );
  if (payload.length > maximumBytes)
    throw new Error("Panel state is too large to export.");
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    scryptSync(passphrase, salt, 32),
    iv,
  );
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.from(
    JSON.stringify({
      format: "panelavo-state-1",
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: ciphertext.toString("base64"),
    }),
  );
}
export function inspectPanelState(bundle, passphrase) {
  checkPassphrase(passphrase);
  if (bundle.length > maximumBytes * 2)
    throw new Error("Recovery bundle is too large.");
  let payload;
  try {
    const envelope = JSON.parse(bundle.toString("utf8"));
    if (envelope.format !== "panelavo-state-1") throw new Error();
    const salt = Buffer.from(envelope.salt, "base64"),
      iv = Buffer.from(envelope.iv, "base64"),
      tag = Buffer.from(envelope.tag, "base64");
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16)
      throw new Error();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      scryptSync(passphrase, salt, 32),
      iv,
    );
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, "base64")),
      decipher.final(),
    ]);
    if (plaintext.length > maximumBytes) throw new Error();
    payload = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new Error(
      "The recovery passphrase is incorrect or the bundle is damaged.",
    );
  }
  if (
    payload.format !== 1 ||
    !/^0\.1\.\d+$/.test(payload.version) ||
    !Array.isArray(payload.files) ||
    payload.files.length > allowed.size
  )
    throw new Error("Unsupported recovery bundle.");
  const seen = new Set();
  for (const file of payload.files) {
    if (
      !allowed.has(file.name) ||
      seen.has(file.name) ||
      typeof file.data !== "string"
    )
      throw new Error("Unsafe recovery bundle path.");
    seen.add(file.name);
    const bytes = Buffer.from(file.data, "base64");
    if (bytes.length > maximumBytes || digest(bytes) !== file.sha256)
      throw new Error("Recovery payload checksum failed.");
    if (file.name !== ".env.local") {
      try {
        JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new Error("Recovery payload contains invalid settings data.");
      }
    }
  }
  if (!seen.has(".env.local"))
    throw new Error("Recovery encryption keys are missing.");
  return payload;
}
export async function restorePanelState(root, bundle, passphrase) {
  root = resolve(root);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error("Restore requires a real panel root directory.");
  const payload = inspectPanelState(bundle, passphrase);
  const version = JSON.parse(
    (await regularFile(join(root, "package.json"))).toString("utf8"),
  ).version;
  if (payload.version !== version)
    throw new Error(
      `Install Panelavo v${payload.version} before restoring this bundle.`,
    );
  for (const name of [".data", ".env.local"]) {
    try {
      await lstat(join(root, name));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    throw new Error(
      "Restore requires a stopped, fresh panel root without .data or .env.local. Preserve existing files separately.",
    );
  }
  const staging = join(root, `.panel-state-restore-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  let movedData = false;
  let createdEnvironment = false;
  try {
    await mkdir(join(staging, ".data"), { mode: 0o700 });
    for (const file of payload.files) {
      let bytes = Buffer.from(file.data, "base64");
      if (file.name === ".data/backup-schedules.json") {
        const value = JSON.parse(bytes.toString("utf8"));
        for (const schedule of Object.values(value.sites ?? {})) {
          schedule.enabled = false;
          for (const key of [
            "leaseToken",
            "leaseExpiresAt",
            "pendingSlot",
            "nextAttemptAt",
          ])
            delete schedule[key];
        }
        bytes = Buffer.from(JSON.stringify(value));
      }
      await writeFile(join(staging, file.name), bytes, {
        mode: 0o600,
        flag: "wx",
      });
    }
    await writeFile(
      join(staging, ".data/recovery-import.json"),
      JSON.stringify({
        version,
        restoredAt: new Date().toISOString(),
        schedulesDisabled: true,
        connectionsRequireSignIn: true,
      }),
      { mode: 0o600 },
    );
    try {
      await lstat(join(root, ".data"));
      throw new Error(
        "Restore requires a stopped, fresh panel root without .data or .env.local. Preserve existing files separately.",
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await rename(join(staging, ".data"), join(root, ".data"));
    movedData = true;
    const environmentHandle = await open(
      join(root, ".env.local"),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (process.platform === "linux" ? constants.O_NOFOLLOW : 0),
      0o600,
    );
    createdEnvironment = true;
    try {
      await environmentHandle.writeFile(
        await regularFile(join(staging, ".env.local")),
      );
    } finally {
      await environmentHandle.close();
    }
  } catch (error) {
    if (createdEnvironment)
      await rm(join(root, ".env.local"), { force: true });
    if (movedData) await rename(join(root, ".data"), join(staging, ".data"));
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return {
    version,
    files: payload.files.length,
    schedulesDisabled: true,
    connectionsRequireSignIn: true,
  };
}
