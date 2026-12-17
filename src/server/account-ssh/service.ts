import { maskSecrets, recordActivity } from "@/server/activity/site-activity";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PanelActor } from "@/server/auth/site-access";
import { decorateUser } from "@/server/auth/panel-roles";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { isMcpCloudInterfaceGrantActive } from "@/server/mcp/oauth";
import { getInstallationIdentity } from "@/server/registration/identity";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import {
  approvalToken,
  commandDigest,
  consumeCommandNonce,
  createCommandNonce,
  invalidateAuthorizationCommands,
  mutateAccountSsh,
  newAuthorizationId,
  readAccountSsh,
  secretHash,
  type AccountSshAuthorization,
} from "./store";

const PENDING_LIFETIME_MS = 10 * 60_000;
const COMMAND_LIFETIME_MS = 60_000;
const unixUser = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/i);
const requestSchema = z.object({
  connectionId: z.string().uuid(),
  cloudAccountId: z.string().min(1).max(128),
  cloudUsername: z.string().min(1).max(160),
  unixUser,
  publicKey: z.string().min(40).max(512),
}).strict();
const commandSchema = z.object({
  id: z.string().uuid(),
  command: z.string().min(1).max(4000).refine((value) => !value.includes("\0")),
  cwd: z.string().min(1).max(512).refine((value) => value.startsWith("/") && !value.includes("\0")).optional(),
  timeoutSeconds: z.number().int().min(1).max(300).optional(),
}).strict();

function requireSuperAdmin(actor: PanelActor) {
  if (actor.user.panelRole !== "super-admin")
    throw new AppError("FORBIDDEN", "Unix account SSH requires a live Super Admin account.", 403);
}
function requireCloudActor(actor: PanelActor) {
  requireSuperAdmin(actor);
  if (actor.authentication !== "mcp" || !actor.credentialId)
    throw new AppError("FORBIDDEN", "A live Panelavo Cloud administration connection is required.", 403);
  return actor.credentialId;
}
async function assertLiveGrant(actor: PanelActor) {
  const grantId = requireCloudActor(actor);
  if (!(await isMcpCloudInterfaceGrantActive(grantId, String(actor.user.id))))
    throw new AppError("FORBIDDEN", "This Panelavo Cloud administration connection is no longer active.", 403);
  return grantId;
}
function parsePublicKey(value: string) {
  const parts = value.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== "ssh-ed25519" || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1]))
    throw new AppError("INVALID_REQUEST", "Use an Ed25519 SSH public key.", 400);
  const blob = Buffer.from(parts[1], "base64");
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.subarray(4, 15).toString("ascii") !== "ssh-ed25519" || blob.readUInt32BE(15) !== 32)
    throw new AppError("INVALID_REQUEST", "The Ed25519 SSH public key is invalid.", 400);
  return {
    publicKey: `ssh-ed25519 ${parts[1]}`,
    fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`,
  };
}
function safe(item: AccountSshAuthorization) {
  return {
    id: item.id,
    status: item.status,
    unixUser: item.targetUnixUser,
    uid: item.targetUid,
    isRoot: item.targetUid === 0,
    publicKeyFingerprint: item.publicKeyFingerprint,
    hostKey: item.hostKey,
    hostKeyFingerprint: item.hostKeyFingerprint,
    port: 22,
  } as const;
}
function matches(actor: PanelActor, item: AccountSshAuthorization) {
  return item.actorId === String(actor.user.id) && item.actorUsername === actor.user.username && item.grantId === actor.credentialId;
}
// Renewing the Cloud connection issues a new grant. The same Super Admin may then
// see and retire authorizations of their own earlier grant once it is no longer
// active, so they are not stranded as "approved" with a key nobody can use.
async function isStaleOwnAuthorization(actor: PanelActor, item: AccountSshAuthorization) {
  return item.actorId === String(actor.user.id) && item.actorUsername === actor.user.username && item.grantId !== actor.credentialId &&
    !(await isMcpCloudInterfaceGrantActive(item.grantId, item.actorId));
}
async function revokeAuthorization(actor: PanelActor, item: AccountSshAuthorization) {
  invalidateAuthorizationCommands(item.id);
  await mutateAccountSsh((state) => {
    const current = state.authorizations.find((row) => row.id === item.id)!;
    current.status = "revocation_pending"; delete current.approvalTokenHash;
  });
  await getCloudPanelClient().manageAccountSsh(actor.cloudPanel, {
    action: "revoke", authorizationId: item.id, targetUnixUser: item.targetUnixUser,
    expectedUid: item.targetUid, expectedActorId: item.actorId,
  });
  return mutateAccountSsh((state) => {
    const current = state.authorizations.find((row) => row.id === item.id)!;
    current.status = "revoked"; current.revokedAt = new Date().toISOString(); return safe(current);
  });
}
async function currentTarget(actor: PanelActor, item: Pick<AccountSshAuthorization, "targetUnixUser">) {
  const target = await getCloudPanelClient().manageAccountSsh(actor.cloudPanel, { action: "inspect", targetUnixUser: item.targetUnixUser });
  return target;
}
function assertTarget(item: AccountSshAuthorization, target: Awaited<ReturnType<typeof currentTarget>>) {
  if (target.username !== item.targetUnixUser || target.uid !== item.targetUid || target.gid !== item.targetGid || target.home !== item.targetHome || target.shell !== item.targetShell || target.hostKeyFingerprint !== item.hostKeyFingerprint)
    throw new AppError("FORBIDDEN", "The Unix account or server SSH identity changed. Reapprove this authorization.", 403);
}

export async function requestAccountSshAuthorization(actor: PanelActor, submitted: unknown) {
  const input = requestSchema.parse(submitted);
  const grantId = await assertLiveGrant(actor);
  const target = await getCloudPanelClient().manageAccountSsh(actor.cloudPanel, { action: "inspect", targetUnixUser: input.unixUser });
  const key = parsePublicKey(input.publicKey);
  const secret = approvalToken();
  const now = Date.now();
  const item: AccountSshAuthorization = {
    id: newAuthorizationId(), connectionId: input.connectionId, cloudAccountId: input.cloudAccountId,
    cloudUsername: input.cloudUsername, actorId: String(actor.user.id), actorUsername: actor.user.username,
    grantId, targetUnixUser: target.username, targetUid: target.uid, targetGid: target.gid,
    targetHome: target.home, targetShell: target.shell, publicKey: key.publicKey,
    publicKeyFingerprint: key.fingerprint, hostKey: target.hostKey, hostKeyFingerprint: target.hostKeyFingerprint,
    status: "pending", createdAt: new Date(now).toISOString(), expiresAt: now + PENDING_LIFETIME_MS,
    approvalTokenHash: secret.hash,
  };
  await mutateAccountSsh((state) => {
    state.authorizations = state.authorizations.filter((row) => !(row.status === "pending" && row.grantId === grantId && row.connectionId === input.connectionId && row.targetUnixUser === item.targetUnixUser));
    state.authorizations.push(item);
  });
  const panelDomain = getPanelPublicDomain();
  if (!panelDomain) throw new AppError("CLOUDPANEL_UNAVAILABLE", "This server has no verified public Panelavo address.", 503);
  return { ...safe(item), approvalUrl: `https://${panelDomain}/account-ssh/continue?id=${encodeURIComponent(item.id)}&token=${encodeURIComponent(secret.token)}` };
}

export async function getAccountSshAuthorization(actor: PanelActor, submitted: unknown) {
  await assertLiveGrant(actor);
  const id = z.object({ id: z.string().uuid() }).strict().parse(submitted).id;
  const item = await readAccountSsh((state) => state.authorizations.find((row) => row.id === id));
  if (item && !matches(actor, item) && (await isStaleOwnAuthorization(actor, item))) {
    if (["revoked", "denied"].includes(item.status)) return safe(item);
    // The key stays forced to prepared commands, so a failed removal is safe to retry later.
    return revokeAuthorization(actor, item).catch(() => ({ ...safe(item), status: "revocation_pending" as const }));
  }
  if (!item || !matches(actor, item)) throw new AppError("SITE_NOT_FOUND", "Unix account SSH authorization not found.", 404);
  return item.status === "approved" ? { ...safe(item), serverIp: (await getInstallationIdentity()).publicIp } : safe(item);
}

export async function getAccountSshApproval(actor: PanelActor, id: string, token: string) {
  requireSuperAdmin(actor);
  const item = await readAccountSsh((state) => state.authorizations.find((row) => row.id === id));
  if (!item || item.status !== "pending" || item.expiresAt <= Date.now() || !item.approvalTokenHash || secretHash(token) !== item.approvalTokenHash || item.actorId !== String(actor.user.id) || item.actorUsername !== actor.user.username)
    throw new AppError("FORBIDDEN", "This Unix account SSH approval is invalid or expired.", 403);
  const target = await currentTarget(actor, item);
  assertTarget(item, target);
  return { ...safe(item), cloudUsername: item.cloudUsername };
}

export async function decideAccountSshAuthorization(actor: PanelActor, submitted: { id: string; token: string; decision: "approve" | "deny"; rootConfirmation?: string }) {
  const preview = await getAccountSshApproval(actor, submitted.id, submitted.token);
  if (preview.isRoot && submitted.decision === "approve" && submitted.rootConfirmation !== "AUTHORIZE UNRESTRICTED ROOT COMMANDS")
    throw new AppError("INVALID_REQUEST", "Type the root authorization warning exactly.", 400);
  if (submitted.decision === "deny") return mutateAccountSsh((state) => {
    const item = state.authorizations.find((row) => row.id === submitted.id);
    if (!item || item.status !== "pending") throw new AppError("INVALID_REQUEST", "This authorization is no longer pending.", 409);
    item.status = "denied"; delete item.approvalTokenHash; return safe(item);
  });
  return mutateAccountSsh(async (state) => {
    const current = state.authorizations.find((row) => row.id === submitted.id);
    if (!current || current.status !== "pending" || current.expiresAt <= Date.now() || !current.approvalTokenHash || secretHash(submitted.token) !== current.approvalTokenHash)
      throw new AppError("INVALID_REQUEST", "This authorization is no longer pending.", 409);
    await getCloudPanelClient().manageAccountSsh(actor.cloudPanel, {
      action: "authorize", authorizationId: current.id, targetUnixUser: current.targetUnixUser,
      expectedUid: current.targetUid, expectedActorId: current.actorId, publicKey: current.publicKey,
    });
    current.status = "approved"; current.approvedAt = new Date().toISOString(); delete current.approvalTokenHash; return safe(current);
  });
}

export async function revokeAccountSshAuthorization(actor: PanelActor, submitted: unknown) {
  await assertLiveGrant(actor);
  const id = z.object({ id: z.string().uuid() }).strict().parse(submitted).id;
  const item = await readAccountSsh((state) => state.authorizations.find((row) => row.id === id));
  if (!item || !(matches(actor, item) || (await isStaleOwnAuthorization(actor, item)))) throw new AppError("SITE_NOT_FOUND", "Unix account SSH authorization not found.", 404);
  try {
    return await revokeAuthorization(actor, item);
  } catch { throw new AppError("CLOUDPANEL_UNAVAILABLE", "SSH use is blocked, but the forced public key still needs removal from the server.", 503); }
}

export async function prepareAccountSshCommand(actor: PanelActor, submitted: unknown) {
  await assertLiveGrant(actor);
  const input = commandSchema.parse(submitted);
  const item = await readAccountSsh((state) => state.authorizations.find((row) => row.id === input.id));
  if (!item || item.status !== "approved" || !matches(actor, item)) throw new AppError("FORBIDDEN", "Unix account SSH is not authorized.", 403);
  assertTarget(item, await currentTarget(actor, item));
  const expiresAt = Date.now() + COMMAND_LIFETIME_MS;
  const nonce = createCommandNonce({ authorizationId: item.id, actor, command: input.command, ...(input.cwd ? { cwd: input.cwd } : {}), digest: commandDigest(input.command, input.cwd), targetUnixUser: item.targetUnixUser, targetUid: item.targetUid, timeoutSeconds: input.timeoutSeconds ?? 180, expiresAt });
  // Server-wide, so only Super Admins see it. Recognisable secrets are masked.
  await recordActivity(actor, null, { kind: "ssh", action: "account-ssh.command", summary: `Ran an SSH command as ${item.targetUnixUser}${input.cwd ? ` in ${input.cwd.slice(0, 200)}` : ""}`, command: maskSecrets(input.command).slice(0, 2000) }, "success");
  return { nonce, expiresAt, sshCommand: `panelavo-account-ssh-v1 ${nonce}` };
}

export async function claimAccountSshCommand(input: { authorizationId: string; nonce: string; targetUnixUser: string; targetUid: number }) {
  const pending = consumeCommandNonce(input.nonce);
  if (!pending || pending.authorizationId !== input.authorizationId || pending.targetUnixUser !== input.targetUnixUser || pending.targetUid !== input.targetUid)
    throw new AppError("FORBIDDEN", "This Unix account SSH command is invalid, expired, or already used.", 403);
  const item = await readAccountSsh((state) => state.authorizations.find((row) => row.id === pending.authorizationId));
  if (!item || item.status !== "approved" || !matches(pending.actor, item)) throw new AppError("FORBIDDEN", "This Unix account SSH authorization was revoked.", 403);
  const liveUser = await decorateUser(await getCloudPanelClient().getCurrentUser(pending.actor.cloudPanel));
  const liveActor: PanelActor = { ...pending.actor, user: liveUser };
  await assertLiveGrant(liveActor);
  assertTarget(item, await currentTarget(liveActor, item));
  if (commandDigest(pending.command, pending.cwd) !== pending.digest) throw new AppError("FORBIDDEN", "The prepared SSH command changed.", 403);
  return { command: pending.command, cwd: pending.cwd ?? item.targetHome, targetUnixUser: item.targetUnixUser, targetUid: item.targetUid, home: item.targetHome, shell: item.targetShell, timeoutSeconds: pending.timeoutSeconds, outputLimitBytes: 1024 * 1024 };
}
