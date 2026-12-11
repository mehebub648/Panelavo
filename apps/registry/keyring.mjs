import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

const PURPOSES = ["delegation", "cloudSsh", "accountSsh", "mfa"];
const KEY = /^[A-Za-z0-9_-]{43}$/;

function validate(value) {
  if (!value || value.version !== 1 || !value.keys || typeof value.keys !== "object")
    throw new Error("Registry keyring is invalid");
  for (const purpose of PURPOSES) {
    const item = value.keys[purpose];
    if (!item || !/^k[1-9]\d*$/.test(item.active ?? "") || !item.values || !KEY.test(item.values[item.active] ?? "") || Object.values(item.values).some((encoded) => !KEY.test(encoded)))
      throw new Error(`Registry ${purpose} key is invalid`);
  }
  return value;
}

function fresh() {
  return {
    version: 1,
    keys: Object.fromEntries(PURPOSES.map((purpose) => [purpose, {
      active: "k1",
      values: { k1: randomBytes(32).toString("base64url") },
    }])),
  };
}

export async function loadRegistryKeyring(path, legacySecret, { allowCreate = true } = {}) {
  if (typeof legacySecret !== "string" || legacySecret.length < 32)
    throw new Error("A legacy registry secret is required for safe credential migration");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700).catch(() => {});
  let value;
  try {
    value = validate(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    if (!allowCreate) throw new Error("Registry encryption keys are missing. Restore the original keyring alongside the data; existing credentials were not changed.");
    value = fresh();
    const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(value, null, 2)); await file.sync(); }
    finally { await file.close(); }
    await chmod(temporary, 0o600);
    try { await link(temporary, path); }
    catch (renameError) {
      if (renameError?.code !== "EEXIST") throw renameError;
      value = validate(JSON.parse(await readFile(path, "utf8")));
    }
    finally { await rm(temporary, { force: true }); }
    const directory = await open(dirname(path), "r").catch((error) => { if (process.platform !== "win32") throw error; return null; });
    if (directory) {
      try { await directory.sync().catch((error) => { if (process.platform !== "win32") throw error; }); }
      finally { await directory.close(); }
    }
  }
  await chmod(path, 0o600);
  return Object.fromEntries(PURPOSES.map((purpose) => {
    const item = value.keys[purpose];
    return [purpose, {
      id: item.active,
      key: Buffer.from(item.values[item.active], "base64url"),
      keys: Object.fromEntries(Object.entries(item.values).map(([id, encoded]) => [id, Buffer.from(encoded, "base64url")])),
      legacySecret,
    }];
  }));
}

export function keyringPathFor(dataPath) {
  return `${dataPath}.keys.json`;
}
