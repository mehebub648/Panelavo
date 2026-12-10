import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PanelActor } from "@/server/auth/site-access";
import { jsonStore } from "@/server/storage/json-store";

export type AccountSshAuthorization = {
  id: string;
  connectionId: string;
  cloudAccountId: string;
  cloudUsername: string;
  actorId: string;
  actorUsername: string;
  grantId: string;
  targetUnixUser: string;
  targetUid: number;
  targetGid: number;
  targetHome: string;
  targetShell: string;
  publicKey: string;
  publicKeyFingerprint: string;
  hostKey: string;
  hostKeyFingerprint: string;
  status: "pending" | "approved" | "denied" | "revocation_pending" | "revoked";
  createdAt: string;
  expiresAt: number;
  approvedAt?: string;
  revokedAt?: string;
  approvalTokenHash?: string;
};

type State = { authorizations: AccountSshAuthorization[] };
const store = jsonStore<State>(
  "account-ssh.json",
  () => ({ authorizations: [] }),
  (value) => {
    const rows = value && typeof value === "object" && Array.isArray((value as State).authorizations)
      ? (value as State).authorizations
      : [];
    return {
      authorizations: rows.filter((row) =>
        Boolean(row) &&
        typeof row.id === "string" &&
        typeof row.actorId === "string" &&
        typeof row.grantId === "string" &&
        typeof row.targetUnixUser === "string" &&
        Number.isSafeInteger(row.targetUid) &&
        typeof row.publicKey === "string" &&
        ["pending", "approved", "denied", "revocation_pending", "revoked"].includes(row.status),
      ),
    };
  },
  true,
);

export type PendingAccountSshCommand = {
  authorizationId: string;
  actor: PanelActor;
  command: string;
  cwd?: string;
  digest: string;
  targetUnixUser: string;
  targetUid: number;
  timeoutSeconds: number;
  expiresAt: number;
};

const globals = globalThis as typeof globalThis & {
  __panelAccountSshMutation?: Promise<void>;
  __panelAccountSshCommands?: Map<string, PendingAccountSshCommand>;
};
globals.__panelAccountSshMutation ??= Promise.resolve();
globals.__panelAccountSshCommands ??= new Map();

export async function mutateAccountSsh<T>(operation: (state: State) => T | Promise<T>) {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const result = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  const queued = globals.__panelAccountSshMutation!.then(async () => {
    try {
      const state = await store.load();
      const value = await operation(state);
      await store.save(state);
      resolve(value);
    } catch (error) { reject(error); }
  });
  globals.__panelAccountSshMutation = queued.catch(() => undefined);
  return result;
}

export async function readAccountSsh<T>(operation: (state: State) => T) {
  await globals.__panelAccountSshMutation;
  return operation(await store.load());
}

export const secretHash = (value: string) => createHash("sha256").update(value, "ascii").digest("base64url");
export function approvalToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: secretHash(token) };
}
export const newAuthorizationId = () => randomUUID();
export function commandDigest(command: string, cwd?: string) {
  return createHash("sha256").update("panelavo-account-ssh-command\0").update(cwd ?? "").update("\0").update(command).digest("base64url");
}
export function createCommandNonce(command: PendingAccountSshCommand) {
  const now = Date.now();
  for (const [key, row] of globals.__panelAccountSshCommands!) if (row.expiresAt <= now) globals.__panelAccountSshCommands!.delete(key);
  const nonce = randomBytes(32).toString("base64url");
  globals.__panelAccountSshCommands!.set(secretHash(nonce), command);
  return nonce;
}
export function consumeCommandNonce(nonce: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) return null;
  const key = secretHash(nonce);
  const row = globals.__panelAccountSshCommands!.get(key) ?? null;
  globals.__panelAccountSshCommands!.delete(key);
  return row && row.expiresAt > Date.now() ? row : null;
}
export function invalidateAuthorizationCommands(id: string) {
  for (const [key, row] of globals.__panelAccountSshCommands!) if (row.authorizationId === id) globals.__panelAccountSshCommands!.delete(key);
}
export function resetAccountSshForTests() {
  globals.__panelAccountSshMutation = Promise.resolve();
  globals.__panelAccountSshCommands?.clear();
}
