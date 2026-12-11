import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { PanelRole } from "@/types/cloudpanel";
import { jsonStore } from "@/server/storage/json-store";
import { AppError } from "@/server/cloudpanel/errors";
import { appSecret } from "./session";

export interface InvitePayload {
  invitationId: string;
  invitationSecret: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  role: PanelRole;
  sites: string[];
  timezone: string;
  invitedBy: string;
  iat: number;
  exp: number;
}

type InvitationState = "pending" | "redeeming" | "consumed" | "revoked";
type InvitationRecord = {
  id: string;
  secretHash: string;
  username: string;
  email: string;
  role: PanelRole;
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
  state: InvitationState;
  redemptionId?: string;
};
type InvitationStore = { invitations: InvitationRecord[] };
export type PublicInvitation = Omit<
  InvitationRecord,
  "secretHash" | "redemptionId"
>;

export const INVITE_TTL_SECONDS = 24 * 60 * 60;

const store = jsonStore<InvitationStore>(
  "user-invitations.json",
  () => ({ invitations: [] }),
  undefined,
  true,
);
// A lock, not just a store queue: redemption saves a "redeeming" mark, creates
// the CloudPanel user, then saves again, so it cannot be one store.mutate.
// Every write to this store goes through it.
let mutationQueue: Promise<unknown> = Promise.resolve();

function mutate<T>(work: () => Promise<T>) {
  const pending = mutationQueue.then(work, work);
  mutationQueue = pending.catch(() => undefined);
  return pending;
}

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function sign(input: string) {
  return createHmac("sha256", appSecret()).update(input).digest("base64url");
}

function secretHash(secret: string) {
  return createHmac("sha256", appSecret())
    .update(`panelavo:user-invitation:v1\0${secret}`)
    .digest("hex");
}

function publicInvitation(record: InvitationRecord): PublicInvitation {
  const {
    secretHash: _secretHash,
    redemptionId: _redemptionId,
    ...safe
  } = record;
  void _secretHash;
  void _redemptionId;
  return safe;
}

function signedPayload(token: string): InvitePayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [head, claims, signature] = parts;
  const expected = Buffer.from(sign(`${head}.${claims}`));
  const received = Buffer.from(signature);
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  )
    return null;
  try {
    const payload = JSON.parse(
      Buffer.from(claims, "base64url").toString("utf8"),
    ) as InvitePayload;
    if (
      typeof payload.invitationId !== "string" ||
      typeof payload.invitationSecret !== "string" ||
      typeof payload.username !== "string" ||
      typeof payload.exp !== "number" ||
      payload.exp * 1000 <= Date.now()
    )
      return null;
    return payload;
  } catch {
    return null;
  }
}

function recordFor(invitations: InvitationRecord[], payload: InvitePayload) {
  const record = invitations.find((item) => item.id === payload.invitationId);
  if (!record) return null;
  const expected = Buffer.from(record.secretHash, "hex");
  const received = Buffer.from(secretHash(payload.invitationSecret), "hex");
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received) ||
    record.username !== payload.username ||
    record.invitedBy !== payload.invitedBy ||
    record.role !== payload.role ||
    Date.parse(record.expiresAt) <= Date.now()
  )
    return null;
  return record;
}

export async function createInvite(
  payload: Omit<
    InvitePayload,
    "invitationId" | "invitationSecret" | "iat" | "exp"
  >,
) {
  const now = Math.floor(Date.now() / 1000);
  const invitationId = randomUUID();
  const invitationSecret = randomBytes(32).toString("base64url");
  const body: InvitePayload = {
    ...payload,
    invitationId,
    invitationSecret,
    iat: now,
    exp: now + INVITE_TTL_SECONDS,
  };
  const head = encode({ alg: "HS256", typ: "JWT" });
  const claims = encode(body);
  const token = `${head}.${claims}.${sign(`${head}.${claims}`)}`;
  const invitation = await mutate(async () => {
    const value = await store.load();
    const record: InvitationRecord = {
      id: invitationId,
      secretHash: secretHash(invitationSecret),
      username: payload.username,
      email: payload.email,
      role: payload.role,
      invitedBy: payload.invitedBy,
      createdAt: new Date(now * 1000).toISOString(),
      expiresAt: new Date(body.exp * 1000).toISOString(),
      state: "pending",
    };
    value.invitations.push(record);
    await store.save(value);
    return publicInvitation(record);
  });
  return { token, invitation };
}

export async function createInviteToken(
  payload: Omit<
    InvitePayload,
    "invitationId" | "invitationSecret" | "iat" | "exp"
  >,
) {
  return (await createInvite(payload)).token;
}

export async function verifyInviteToken(token: string) {
  const payload = signedPayload(token);
  if (!payload) return null;
  const record = recordFor((await store.load()).invitations, payload);
  return record?.state === "pending" ? payload : null;
}

export async function redeemInviteToken<T>(
  token: string,
  work: (payload: InvitePayload) => Promise<T>,
) {
  return mutate(async () => {
    const payload = signedPayload(token);
    if (!payload)
      throw new AppError(
        "INVALID_REQUEST",
        "This invitation link is invalid or has expired.",
        400,
      );
    const value = await store.load();
    const record = recordFor(value.invitations, payload);
    if (!record || record.state !== "pending")
      throw new AppError(
        "INVALID_REQUEST",
        "This invitation link is invalid, revoked, or already used.",
        400,
      );
    const redemptionId = randomUUID();
    record.state = "redeeming";
    record.redemptionId = redemptionId;
    await store.save(value);
    try {
      const result = await work(payload);
      record.state = "consumed";
      delete record.redemptionId;
      await store.save(value);
      return result;
    } catch (error) {
      if (
        record.state === "redeeming" &&
        record.redemptionId === redemptionId
      ) {
        record.state = "pending";
        delete record.redemptionId;
        await store.save(value);
      }
      throw error;
    }
  });
}

export async function listInvitations(): Promise<PublicInvitation[]> {
  const now = Date.now();
  return (await store.load()).invitations
    .filter(
      (item) => item.state === "pending" && Date.parse(item.expiresAt) > now,
    )
    .map(publicInvitation)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function revokeInvitation(id: string) {
  return mutate(async () => {
    const value = await store.load();
    const record = value.invitations.find((item) => item.id === id);
    if (!record || record.state !== "pending")
      throw new AppError(
        "INVALID_REQUEST",
        "This invitation is no longer pending.",
        409,
      );
    record.state = "revoked";
    await store.save(value);
    return publicInvitation(record);
  });
}

export function resetInvitationQueueForTests() {
  mutationQueue = Promise.resolve();
}
