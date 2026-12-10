import { createHash } from "node:crypto";
import { z } from "zod";
import type { PanelActor } from "@/server/auth/site-access";
import { writableSiteForActor } from "@/server/auth/site-access";
import { decorateUser } from "@/server/auth/panel-roles";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { isMcpCloudInterfaceGrantActive } from "@/server/mcp/oauth";
import { getInstallationIdentity } from "@/server/registration/identity";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { manageSiteSectionForActor } from "@/server/sites/site-section-service";
import {
  approvalToken,
  commandDigest,
  consumeCommandNonce,
  createCommandNonce,
  mutateCloudSsh,
  newAuthorizationId,
  readCloudSsh,
  secretHash,
  type CloudSshAuthorization,
} from "./store";

const PENDING_LIFETIME_MS = 10 * 60_000;
const COMMAND_LIFETIME_MS = 60_000;

function requiredSiteUser(value: string | undefined) {
  if (!value)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "CloudPanel did not return the website Unix user.",
      503,
    );
  return value;
}

const authorizationRequestSchema = z
  .object({
    domain: z.string().min(1).max(253),
    publicKey: z.string().min(40).max(512),
    connectionId: z.string().uuid(),
    cloudAccountId: z.string().min(1).max(128),
    cloudUsername: z.string().min(1).max(160),
  })
  .strict();

const commandRequestSchema = z
  .object({
    id: z.string().uuid(),
    command: z.string().min(1).max(4000).refine((value) => !value.includes("\0")),
    cwd: z.string().max(512).optional(),
  })
  .strict();

function requireCloudActor(actor: PanelActor) {
  if (actor.authentication !== "mcp" || !actor.credentialId)
    throw new AppError(
      "FORBIDDEN",
      "A live Panelavo Cloud connection is required.",
      403,
    );
  return actor.credentialId;
}

async function assertLiveGrant(actor: PanelActor) {
  const grantId = requireCloudActor(actor);
  if (!(await isMcpCloudInterfaceGrantActive(grantId, String(actor.user.id))))
    throw new AppError(
      "FORBIDDEN",
      "This Panelavo Cloud connection is no longer active.",
      403,
    );
  return grantId;
}

export function parseCloudSshPublicKey(value: string) {
  const parts = value.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== "ssh-ed25519" || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1]))
    throw new AppError("INVALID_REQUEST", "Use an Ed25519 SSH public key.", 400);
  const blob = Buffer.from(parts[1], "base64");
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.subarray(4, 15).toString("ascii") !== "ssh-ed25519" || blob.readUInt32BE(15) !== 32)
    throw new AppError("INVALID_REQUEST", "The Ed25519 SSH public key is invalid.", 400);
  const publicKey = `ssh-ed25519 ${parts[1]}`;
  const digest = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  return { publicKey, fingerprint: `SHA256:${digest}` };
}

function safeAuthorization(item: CloudSshAuthorization) {
  return {
    id: item.id,
    status: item.status,
    domain: item.domain,
    unixUser: item.unixUser,
    publicKeyFingerprint: item.publicKeyFingerprint,
    ...(item.hostKey ? { hostKey: item.hostKey } : {}),
    ...(item.hostKeyFingerprint ? { hostKeyFingerprint: item.hostKeyFingerprint } : {}),
    port: 22,
    sshUser: "panelavo-cloud",
  } as const;
}

function matchingAuthorization(actor: PanelActor, item: CloudSshAuthorization) {
  return (
    item.actorId === String(actor.user.id) &&
    item.grantId === actor.credentialId &&
    item.actorUsername === actor.user.username
  );
}

async function hostIdentity(actor: PanelActor, domain: string) {
  const { client } = await writableSiteForActor(actor, domain);
  let value: { capability?: unknown; hostKey?: unknown; hostKeyFingerprint?: unknown };
  try {
    value = (await client.getSiteSection(
      actor.cloudPanel,
      domain,
      "cloud-ssh-host",
    )) as typeof value;
  } catch {
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Cloud SSH requires the trusted host component to be installed on this server.",
      503,
    );
  }
  if (
    value?.capability !== "cloud-ssh-v1" ||
    typeof value.hostKey !== "string" ||
    typeof value.hostKeyFingerprint !== "string"
  )
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Cloud SSH requires the trusted host component to be installed on this server.",
      503,
    );
  return { hostKey: value.hostKey, hostKeyFingerprint: value.hostKeyFingerprint };
}

export async function requestCloudSshAuthorization(
  actor: PanelActor,
  submitted: unknown,
) {
  const input = authorizationRequestSchema.parse(submitted);
  const grantId = await assertLiveGrant(actor);
  const access = await writableSiteForActor(actor, input.domain);
  await hostIdentity(actor, access.site.domain);
  const key = parseCloudSshPublicKey(input.publicKey);
  const secret = approvalToken();
  const id = newAuthorizationId();
  const now = Date.now();
  const item: CloudSshAuthorization = {
    id,
    connectionId: input.connectionId,
    cloudAccountId: input.cloudAccountId,
    cloudUsername: input.cloudUsername,
    actorId: String(actor.user.id),
    actorUsername: actor.user.username,
    grantId,
    domain: access.site.domain,
    siteId: access.site.id,
    unixUser: requiredSiteUser(access.site.siteUser),
    publicKey: key.publicKey,
    publicKeyFingerprint: key.fingerprint,
    status: "pending",
    createdAt: new Date(now).toISOString(),
    expiresAt: now + PENDING_LIFETIME_MS,
    approvalTokenHash: secret.hash,
  };
  await mutateCloudSsh((state) => {
    state.authorizations = state.authorizations.filter(
      (candidate) =>
        !(
          candidate.status === "pending" &&
          candidate.grantId === grantId &&
          candidate.connectionId === input.connectionId &&
          candidate.domain.toLowerCase() === item.domain.toLowerCase()
        ),
    );
    state.authorizations.push(item);
  });
  const panelDomain = getPanelPublicDomain();
  if (!panelDomain)
    throw new AppError("CLOUDPANEL_UNAVAILABLE", "This server has no verified public Panelavo address.", 503);
  return {
    ...safeAuthorization(item),
    approvalUrl: `https://${panelDomain}/cloud-ssh/continue?id=${encodeURIComponent(id)}&token=${encodeURIComponent(secret.token)}`,
  };
}

export async function getCloudSshAuthorization(actor: PanelActor, submitted: unknown) {
  const grantId = await assertLiveGrant(actor);
  const id = z.object({ id: z.string().uuid() }).strict().parse(submitted).id;
  const item = await readCloudSsh((state) => state.authorizations.find((candidate) => candidate.id === id));
  if (!item || item.grantId !== grantId || !matchingAuthorization(actor, item))
    throw new AppError("SITE_NOT_FOUND", "Cloud SSH authorization not found.", 404);
  return item.status === "approved"
    ? {
        ...safeAuthorization(item),
        serverIp: (await getInstallationIdentity()).publicIp,
      }
    : safeAuthorization(item);
}

export async function getCloudSshApproval(actor: PanelActor, id: string, token: string) {
  const item = await readCloudSsh((state) => state.authorizations.find((candidate) => candidate.id === id));
  if (
    !item ||
    item.status !== "pending" ||
    item.expiresAt <= Date.now() ||
    !item.approvalTokenHash ||
    secretHash(token) !== item.approvalTokenHash ||
    item.actorId !== String(actor.user.id) ||
    item.actorUsername !== actor.user.username
  )
    throw new AppError("FORBIDDEN", "This Cloud SSH approval is invalid or expired.", 403);
  const access = await writableSiteForActor(actor, item.domain);
  if (access.site.id !== item.siteId || access.site.siteUser !== item.unixUser)
    throw new AppError("FORBIDDEN", "The website identity changed. Create a new authorization request.", 403);
  return { ...safeAuthorization(item), cloudUsername: item.cloudUsername, ...(await hostIdentity(actor, item.domain)) };
}

export async function decideCloudSshAuthorization(
  actor: PanelActor,
  submitted: { id: string; token: string; decision: "approve" | "deny" },
) {
  const preview = await getCloudSshApproval(actor, submitted.id, submitted.token);
  if (submitted.decision === "deny") {
    return mutateCloudSsh((state) => {
      const item = state.authorizations.find((candidate) => candidate.id === submitted.id);
      if (!item || item.status !== "pending")
        throw new AppError("INVALID_REQUEST", "This Cloud SSH approval is no longer pending.", 409);
      item.status = "denied";
      delete item.approvalTokenHash;
      return safeAuthorization(item);
    });
  }
  const serverIp = (await getInstallationIdentity()).publicIp;
  const approved = await mutateCloudSsh(async (state) => {
    const item = state.authorizations.find((candidate) => candidate.id === submitted.id);
    if (
      !item ||
      item.status !== "pending" ||
      item.expiresAt <= Date.now() ||
      !item.approvalTokenHash ||
      secretHash(submitted.token) !== item.approvalTokenHash
    )
      throw new AppError("INVALID_REQUEST", "This Cloud SSH approval is no longer pending.", 409);
    const access = await writableSiteForActor(actor, item.domain);
    if (access.site.id !== item.siteId || access.site.siteUser !== item.unixUser)
      throw new AppError("FORBIDDEN", "The website identity changed. Create a new authorization request.", 403);
    await access.client.manageSiteSection(actor.cloudPanel, item.domain, "cloud-ssh", {
      action: "authorize",
      authorizationId: item.id,
      publicKey: item.publicKey,
      expectedActorId: item.actorId,
      expectedSiteId: item.siteId,
      expectedUnixUser: item.unixUser,
    });
    item.status = "approved";
    item.approvedAt = new Date().toISOString();
    item.hostKey = preview.hostKey;
    item.hostKeyFingerprint = preview.hostKeyFingerprint;
    delete item.approvalTokenHash;
    return safeAuthorization(item);
  });
  return {
    ...approved,
    serverIp,
  };
}

export async function revokeCloudSshAuthorization(actor: PanelActor, submitted: unknown) {
  await assertLiveGrant(actor);
  const id = z.object({ id: z.string().uuid() }).strict().parse(submitted).id;
  const item = await readCloudSsh((state) => state.authorizations.find((candidate) => candidate.id === id));
  if (!item || !matchingAuthorization(actor, item))
    throw new AppError("SITE_NOT_FOUND", "Cloud SSH authorization not found.", 404);
  if (item.status === "approved" || item.status === "revoked") {
    await mutateCloudSsh((state) => {
      const current = state.authorizations.find((candidate) => candidate.id === id)!;
      current.status = "revoked";
      current.revokedAt = new Date().toISOString();
      delete current.approvalTokenHash;
    });
    const access = await writableSiteForActor(actor, item.domain);
    await access.client.manageSiteSection(actor.cloudPanel, item.domain, "cloud-ssh", {
      action: "revoke",
      authorizationId: item.id,
      expectedActorId: item.actorId,
      expectedSiteId: item.siteId,
      expectedUnixUser: item.unixUser,
    });
  }
  return mutateCloudSsh((state) => {
    const current = state.authorizations.find((candidate) => candidate.id === id)!;
    current.status = "revoked";
    current.revokedAt = new Date().toISOString();
    delete current.approvalTokenHash;
    return safeAuthorization(current);
  });
}

export async function prepareCloudSshCommand(actor: PanelActor, submitted: unknown) {
  await assertLiveGrant(actor);
  const input = commandRequestSchema.parse(submitted);
  const item = await readCloudSsh((state) => state.authorizations.find((candidate) => candidate.id === input.id));
  if (!item || item.status !== "approved" || !matchingAuthorization(actor, item))
    throw new AppError("FORBIDDEN", "Cloud SSH is not authorized for this website.", 403);
  const access = await writableSiteForActor(actor, item.domain);
  if (access.site.id !== item.siteId || access.site.siteUser !== item.unixUser)
    throw new AppError("FORBIDDEN", "The website identity or assignment changed.", 403);
  const expiresAt = Date.now() + COMMAND_LIFETIME_MS;
  const nonce = createCommandNonce({
    authorizationId: item.id,
    actor,
    command: input.command,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    commandDigest: commandDigest(input.command, input.cwd),
    unixUser: item.unixUser,
    expiresAt,
  });
  return { nonce, expiresAt, sshCommand: `panelavo-cloud-v1 ${nonce}` };
}

export async function executeCloudSshCommand(input: {
  authorizationId: string;
  nonce: string;
  transportUser: string;
}) {
  const pending = consumeCommandNonce(input.nonce);
  if (!pending || pending.authorizationId !== input.authorizationId || input.transportUser !== "panelavo-cloud")
    throw new AppError("FORBIDDEN", "This Cloud SSH command is invalid, expired, or already used.", 403);
  const item = await readCloudSsh((state) => state.authorizations.find((candidate) => candidate.id === pending.authorizationId));
  if (!item || item.status !== "approved" || !matchingAuthorization(pending.actor, item))
    throw new AppError("FORBIDDEN", "Cloud SSH authorization was revoked.", 403);
  const liveUser = await decorateUser(
    await getCloudPanelClient().getCurrentUser(pending.actor.cloudPanel),
  );
  if (
    liveUser.status === false ||
    String(liveUser.id) !== item.actorId ||
    liveUser.username !== item.actorUsername
  )
    throw new AppError("FORBIDDEN", "The Panelavo user is no longer active.", 403);
  const liveActor: PanelActor = { ...pending.actor, user: liveUser };
  await assertLiveGrant(liveActor);
  const access = await writableSiteForActor(liveActor, item.domain);
  if (access.site.id !== item.siteId || access.site.siteUser !== item.unixUser)
    throw new AppError("FORBIDDEN", "The website identity or assignment changed.", 403);
  if (commandDigest(pending.command, pending.cwd) !== pending.commandDigest)
    throw new AppError("FORBIDDEN", "The prepared Cloud SSH command changed.", 403);
  return manageSiteSectionForActor(liveActor, item.domain, "terminal", {
    action: "exec",
    command: pending.command,
    ...(pending.cwd ? { cwd: pending.cwd } : {}),
  });
}
