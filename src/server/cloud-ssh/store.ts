import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PanelActor } from "@/server/auth/site-access";
import { jsonStore } from "@/server/storage/json-store";

export type CloudSshAuthorization = {
  id: string;
  connectionId: string;
  cloudAccountId: string;
  cloudUsername: string;
  actorId: string;
  actorUsername: string;
  grantId: string;
  domain: string;
  siteId: string;
  unixUser: string;
  publicKey: string;
  publicKeyFingerprint: string;
  status: "pending" | "approved" | "denied" | "revoked";
  createdAt: string;
  expiresAt: number;
  approvedAt?: string;
  revokedAt?: string;
  approvalTokenHash?: string;
  hostKey?: string;
  hostKeyFingerprint?: string;
};

type CloudSshState = { authorizations: CloudSshAuthorization[] };

const store = jsonStore<CloudSshState>(
  "cloud-ssh.json",
  () => ({ authorizations: [] }),
  (value) => {
    if (!value || typeof value !== "object") return { authorizations: [] };
    const items = Array.isArray((value as CloudSshState).authorizations)
      ? (value as CloudSshState).authorizations
      : [];
    return {
      authorizations: items.filter(
        (item) =>
          item &&
          typeof item.id === "string" &&
          typeof item.actorId === "string" &&
          typeof item.grantId === "string" &&
          typeof item.domain === "string" &&
          typeof item.siteId === "string" &&
          typeof item.unixUser === "string" &&
          typeof item.publicKey === "string" &&
          ["pending", "approved", "denied", "revoked"].includes(item.status),
      ),
    };
  },
  true,
);

const globalState = globalThis as typeof globalThis & {
  __panelCloudSshMutation?: Promise<void>;
  __panelCloudSshCommands?: Map<string, PendingCloudSshCommand>;
};
globalState.__panelCloudSshMutation ??= Promise.resolve();
globalState.__panelCloudSshCommands ??= new Map();

export async function mutateCloudSsh<T>(operation: (state: CloudSshState) => T | Promise<T>) {
  let resolveResult!: (value: T | PromiseLike<T>) => void;
  let rejectResult!: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const queued = globalState.__panelCloudSshMutation!.then(async () => {
    try {
      const state = await store.load();
      const value = await operation(state);
      await store.save(state);
      resolveResult(value);
    } catch (error) {
      rejectResult(error);
    }
  });
  globalState.__panelCloudSshMutation = queued.catch(() => undefined);
  return result;
}

export async function readCloudSsh<T>(operation: (state: CloudSshState) => T) {
  await globalState.__panelCloudSshMutation;
  return operation(await store.load());
}

export function approvalToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: secretHash(token) };
}

export function secretHash(value: string) {
  return createHash("sha256").update(value, "ascii").digest("base64url");
}

export function newAuthorizationId() {
  return randomUUID();
}

export type PendingCloudSshCommand = {
  authorizationId: string;
  actor: PanelActor;
  command: string;
  cwd?: string;
  commandDigest: string;
  unixUser: string;
  expiresAt: number;
};

export function commandDigest(command: string, cwd?: string) {
  return createHash("sha256")
    .update("panelavo-cloud-ssh-command\0")
    .update(cwd ?? "")
    .update("\0")
    .update(command)
    .digest("base64url");
}

export function createCommandNonce(command: PendingCloudSshCommand) {
  const nonce = randomBytes(32).toString("base64url");
  const commands = globalState.__panelCloudSshCommands!;
  const now = Date.now();
  for (const [key, item] of commands) if (item.expiresAt <= now) commands.delete(key);
  commands.set(secretHash(nonce), command);
  return nonce;
}

export function consumeCommandNonce(nonce: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) return null;
  const commands = globalState.__panelCloudSshCommands!;
  const key = secretHash(nonce);
  const item = commands.get(key) ?? null;
  commands.delete(key);
  return item && item.expiresAt > Date.now() ? item : null;
}

export function resetCloudSshForTests() {
  globalState.__panelCloudSshMutation = Promise.resolve();
  globalState.__panelCloudSshCommands?.clear();
}
