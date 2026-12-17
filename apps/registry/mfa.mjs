import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const CODE = /^\d{6}$/;
const RECOVERY = /^[A-Z2-9]{5}-[A-Z2-9]{5}$/;

function base32Encode(bytes) {
  let bits = 0, value = 0, output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { output += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) output += ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(value) {
  let bits = 0, current = 0;
  const output = [];
  for (const character of String(value).replaceAll("=", "").toUpperCase()) {
    const index = ALPHABET.indexOf(character);
    if (index < 0) throw new Error("Invalid MFA secret");
    current = (current << 5) | index; bits += 5;
    if (bits >= 8) { output.push((current >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(output);
}

function equal(left, right) {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function aad(accountId) { return Buffer.from(`panelavo-cloud-mfa\0${accountId}`); }

export function sealMfaSecret(secret, keyring, accountId) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", keyring.key, iv);
  cipher.setAAD(aad(accountId));
  const bytes = Buffer.concat([cipher.update(secret, "ascii"), cipher.final()]);
  return ["v1", keyring.id, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), bytes.toString("base64url")].join(".");
}

export function openMfaSecret(encrypted, keyring, accountId) {
  const [version, id, iv, tag, bytes, extra] = String(encrypted).split(".");
  const key = version === "v1" && !extra ? keyring.keys?.[id] : null;
  if (!key || !iv || !tag || !bytes) throw new Error("MFA enrollment cannot be decrypted");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(aad(accountId)); decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(bytes, "base64url")), decipher.final()]).toString("ascii");
}

export function createMfaSetup(keyring, accountId, username, origin) {
  const secret = base32Encode(randomBytes(20));
  return {
    encryptedSecret: sealMfaSecret(secret, keyring, accountId),
    secret,
    uri: mfaSetupUri(secret, username),
    createdAt: Date.now(),
    origin,
  };
}

export function mfaSetupUri(secret, username) {
  const label = encodeURIComponent(`Panelavo Cloud:${username}`);
  const issuer = encodeURIComponent("Panelavo Cloud");
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

export function totp(secret, time = Date.now()) {
  const counter = Math.floor(time / 30_000);
  const message = Buffer.alloc(8); message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, "0");
}

export function recoveryHash(code, keyring) {
  return `${keyring.id}.${createHmac("sha256", keyring.key).update("recovery\0").update(code).digest("base64url")}`;
}

export function createRecoveryCodes(keyring, count = 10) {
  const codes = Array.from({ length: count }, () => {
    const bytes = randomBytes(10);
    let raw = "";
    for (let index = 0; index < 10; index += 1) raw += "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[bytes[index] % 32];
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map((code) => recoveryHash(code, keyring)) };
}

export function verifyMfaCode(account, submitted, keyring, now = Date.now()) {
  const code = String(submitted ?? "").trim().toUpperCase();
  if (!account?.mfa) return null;
  if (CODE.test(code)) {
    // Passkey-only accounts have recovery codes but no authenticator app.
    if (!account.mfa.encryptedSecret) return null;
    const secret = openMfaSecret(account.mfa.encryptedSecret, keyring, account.id);
    for (const offset of [-30_000, 0, 30_000]) if (equal(totp(secret, now + offset), code)) return { type: "totp" };
    return null;
  }
  if (RECOVERY.test(code)) {
    const hashes = account.mfa.recoveryCodeHashes ?? [];
    for (const candidate of hashes) {
      const [id, digest, extra] = String(candidate).split(".");
      const key = !extra && keyring.keys?.[id];
      if (key && equal(digest, createHmac("sha256", key).update("recovery\0").update(code).digest("base64url"))) return { type: "recovery", hash: candidate };
    }
    return null;
  }
  return null;
}
