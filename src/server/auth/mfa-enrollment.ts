import { randomBytes } from "node:crypto";
import { encryptedJsonStore } from "@/server/storage/encrypted-json-store";

type PendingEnrollment = { secret: string; expiresAt: number };
type Store = { users: Record<string, PendingEnrollment> };

const pending = encryptedJsonStore<Store>("mfa-enrollments.enc", () => ({
  users: {},
}));
const TTL_MS = 10 * 60_000;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32(value: Buffer) {
  let bits = "";
  for (const byte of value) bits += byte.toString(2).padStart(8, "0");
  let output = "";
  for (let index = 0; index < bits.length; index += 5)
    output +=
      alphabet[Number.parseInt(bits.slice(index, index + 5).padEnd(5, "0"), 2)];
  return output;
}

export async function beginMfaEnrollment(username: string) {
  const secret = base32(randomBytes(20));
  await pending.mutate((store) => {
    store.users[username] = { secret, expiresAt: Date.now() + TTL_MS };
  });
  return secret;
}

export async function getMfaEnrollment(username: string) {
  const enrollment = (await pending.load()).users[username];
  if (enrollment && enrollment.expiresAt > Date.now()) return enrollment.secret;
  if (enrollment)
    await pending.mutate((store) => {
      const current = store.users[username];
      if (current && current.expiresAt <= Date.now())
        delete store.users[username];
    });
  return null;
}

export async function clearMfaEnrollment(username: string) {
  await pending.mutate((store) => {
    delete store.users[username];
  });
}
