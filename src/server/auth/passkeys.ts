import { createHash } from "node:crypto";
import type { CloudPanelSession, CloudPanelUser } from "@/types/cloudpanel";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { jsonStore } from "@/server/storage/json-store";
// Shared with Panelavo Cloud and bundled at build time, like connect-apps.mjs:
// the panel never contacts the Cloud for this.
import {
  createChallenges,
  PasskeyError,
  readRegistration,
  verifyAssertion,
  type AssertionResponse,
  type PasskeyChallenges,
  type PasskeySite,
  type RegistrationResponse,
  type StoredPasskey,
} from "../../../apps/registry/passkeys.mjs";

export const MAX_PASSKEYS = 20;
export const PASSKEY_CHALLENGE_SECONDS = 5 * 60;
// EdDSA, ES256 and RS256, in order of preference.
const ALGORITHMS = [-8, -7, -257];

/** A public key with metadata. The account itself stays in CloudPanel. */
type PasskeyRecord = StoredPasskey & {
  userId: string;
  username: string;
  rpId: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
};
type Store = { passkeys: PasskeyRecord[] };

export type PublicPasskey = {
  id: string;
  name: string;
  synced: boolean;
  createdAt: string;
  lastUsedAt?: string;
  /** Set when the passkey was made for an earlier panel address. */
  otherAddress?: string;
};

const store = jsonStore<Store>(
  "passkeys.json",
  () => ({ passkeys: [] }),
  undefined,
  true,
);

// Next.js loads modules twice, so pending challenges live on the process.
const globalChallenges = globalThis as typeof globalThis & {
  __panelPasskeyChallenges?: PasskeyChallenges;
};
const challenges = () =>
  (globalChallenges.__panelPasskeyChallenges ??= createChallenges());

const sameAccount = (
  item: PasskeyRecord,
  account: { id: string; username: string },
) =>
  item.userId === String(account.id) &&
  item.username === account.username.toLowerCase();

/** The address passkeys are bound to, or null while the panel has no domain. */
export function passkeySite(): PasskeySite | null {
  const rpId = getPanelPublicDomain();
  return rpId ? { origin: `https://${rpId}`, rpId } : null;
}

/** Browsers offer passkeys only on the exact address they were made for. */
export function passkeysWorkOnHost(host: string | null | undefined) {
  const site = passkeySite();
  return Boolean(site && host?.trim().toLowerCase() === site.rpId);
}

function requireSite(host: string | null) {
  const site = passkeySite();
  if (!site || !passkeysWorkOnHost(host))
    throw new AppError(
      "INVALID_REQUEST",
      site
        ? `Passkeys work only on ${site.origin}. Open the panel there.`
        : "Set up the panel's HTTPS address before using passkeys.",
      409,
    );
  return site;
}

/** Turns a rejected WebAuthn response into an error the browser may show. */
function checked<T>(
  code: "INVALID_CREDENTIALS" | "INVALID_REQUEST",
  work: () => T,
) {
  try {
    return work();
  } catch (error) {
    if (error instanceof PasskeyError)
      throw new AppError(
        code,
        error.message,
        code === "INVALID_CREDENTIALS" ? 401 : 400,
      );
    throw error;
  }
}

export async function listPasskeys(account: {
  id: string;
  username: string;
}): Promise<PublicPasskey[]> {
  const rpId = passkeySite()?.rpId;
  return (await store.load()).passkeys
    .filter((item) => sameAccount(item, account))
    .map((item) => ({
      id: item.id,
      name: item.name,
      synced: item.synced,
      createdAt: item.createdAt,
      ...(item.lastUsedAt ? { lastUsedAt: item.lastUsedAt } : {}),
      ...(item.rpId === rpId ? {} : { otherAddress: item.rpId }),
    }));
}

// A challenge belongs to one browser session, account and MFA state: proof
// given without a code is worthless once the account requires one.
const registrationOwner = (sessionId: string, user: CloudPanelUser) =>
  `${sessionId}:${user.id}:${user.mfa === true}`;

/** Call only after the password (and authenticator code) was verified. */
export async function beginPasskeyRegistration(input: {
  host: string | null;
  sessionId: string;
  user: CloudPanelUser;
}) {
  const site = requireSite(input.host);
  const { user } = input;
  const own = (await store.load()).passkeys.filter((item) =>
    sameAccount(item, user),
  );
  if (own.length >= MAX_PASSKEYS)
    throw new AppError(
      "INVALID_REQUEST",
      `An account can have ${MAX_PASSKEYS} passkeys. Remove one first.`,
      409,
    );
  return {
    challenge: challenges().create(
      "register",
      registrationOwner(input.sessionId, user),
    ),
    rp: { id: site.rpId, name: "Panelavo" },
    user: {
      id: createHash("sha256")
        .update(`panelavo:passkey-user:${site.rpId}:${user.id}`)
        .digest("base64url"),
      name: user.username,
      displayName:
        [user.firstName, user.lastName].filter(Boolean).join(" ") ||
        user.username,
    },
    pubKeyCredParams: ALGORITHMS.map((alg) => ({
      type: "public-key" as const,
      alg,
    })),
    authenticatorSelection: {
      residentKey: "required" as const,
      requireResidentKey: true,
      userVerification: "required" as const,
    },
    excludeCredentials: own
      .filter((item) => item.rpId === site.rpId)
      .map(({ id, transports }) => ({
        type: "public-key" as const,
        id,
        ...(transports.length ? { transports } : {}),
      })),
    attestation: "none" as const,
    timeout: PASSKEY_CHALLENGE_SECONDS * 1000,
  };
}

export async function finishPasskeyRegistration(input: {
  host: string | null;
  sessionId: string;
  user: CloudPanelUser;
  name: string;
  response: RegistrationResponse;
}) {
  const site = requireSite(input.host);
  const passkey = checked("INVALID_REQUEST", () => {
    const result = readRegistration(input.response, site);
    challenges().take(
      result.challenge,
      "register",
      registrationOwner(input.sessionId, input.user),
    );
    return result.passkey;
  });
  const name =
    input.name
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 60) || "Passkey";
  await store.mutate((value) => {
    if (value.passkeys.some((item) => item.id === passkey.id))
      throw new AppError(
        "INVALID_REQUEST",
        "This passkey is already in use.",
        409,
      );
    if (
      value.passkeys.filter((item) => sameAccount(item, input.user)).length >=
      MAX_PASSKEYS
    )
      throw new AppError("INVALID_REQUEST", "Remove a passkey first.", 409);
    value.passkeys.push({
      ...passkey,
      userId: String(input.user.id),
      username: input.user.username.toLowerCase(),
      rpId: site.rpId,
      name,
      createdAt: new Date().toISOString(),
    });
  });
  return { id: passkey.id, name };
}

export function beginPasskeySignIn(host: string | null, browser: string) {
  const site = requireSite(host);
  return {
    challenge: challenges().create("login", browser),
    rpId: site.rpId,
    userVerification: "required" as const,
    timeout: PASSKEY_CHALLENGE_SECONDS * 1000,
  };
}

/** The CloudPanel account behind a passkey, read live and compared by id. */
async function liveAccount(record: PasskeyRecord) {
  const changed = () =>
    new AppError(
      "INVALID_CREDENTIALS",
      "The account of this passkey was disabled, removed or replaced.",
      401,
    );
  const cloudPanel: CloudPanelSession = {
    cookies: {},
    usernameHint: record.username,
    userId: record.userId,
    cliAuthenticated: true,
  };
  let user: CloudPanelUser;
  try {
    user = await getCloudPanelClient().getCurrentUser(cloudPanel);
  } catch (error) {
    if (error instanceof AppError && error.code === "SESSION_EXPIRED")
      throw changed();
    throw error;
  }
  if (!sameAccount(record, user) || user.status === false) throw changed();
  return { cloudPanel, user };
}

/**
 * Verifies a passkey sign-in. The device has checked the person, so this
 * stands for password and authenticator code together.
 */
export async function finishPasskeySignIn(input: {
  host: string | null;
  browser: string;
  response: AssertionResponse;
}) {
  const site = requireSite(input.host);
  const find = (value: Store) =>
    value.passkeys.find(
      (item) => item.id === input.response.id && item.rpId === site.rpId,
    );
  const known = find(await store.load());
  if (!known)
    throw new AppError(
      "INVALID_CREDENTIALS",
      "This passkey is not linked to an account on this server. It may have been removed.",
      401,
    );
  const counter = checked("INVALID_CREDENTIALS", () => {
    const result = verifyAssertion(input.response, known, site);
    challenges().take(result.challenge, "login", input.browser);
    return result.counter;
  });
  const account = await liveAccount(known);
  await store.mutate((value) => {
    const live = find(value);
    if (
      !live ||
      !sameAccount(live, account.user) ||
      live.publicKey !== known.publicKey ||
      live.counter !== known.counter
    )
      throw new AppError(
        "INVALID_CREDENTIALS",
        "This passkey could not be verified.",
        401,
      );
    live.counter = counter;
    live.lastUsedAt = new Date().toISOString();
  });
  return { ...account, passkeyId: known.id };
}

/** Names the account in the audit entry of a refused sign-in. */
export async function passkeyUsername(id: string) {
  return (await store.load()).passkeys.find((item) => item.id === id)?.username;
}

export async function removePasskey(
  id: string,
  account: { id: string; username: string },
) {
  return store.mutate((value) => {
    const found = value.passkeys.find(
      (item) => item.id === id && sameAccount(item, account),
    );
    if (found)
      value.passkeys = value.passkeys.filter((item) => item !== found);
    return found ? { id: found.id, name: found.name } : null;
  });
}

/** Removes every passkey of an account, also those of an earlier namesake. */
export async function revokeAllPasskeys(userId: string, username: string) {
  await store.mutate((value) => {
    value.passkeys = value.passkeys.filter(
      (item) =>
        item.userId !== String(userId) &&
        item.username !== username.toLowerCase(),
    );
  });
}

/** Sessions started with a passkey end when that passkey is gone. */
export async function isPasskeyActive(id: string, userId: string) {
  return (await store.load()).passkeys.some(
    (item) => item.id === id && item.userId === userId,
  );
}
