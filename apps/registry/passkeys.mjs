import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";

const MAX_PASSKEYS = 20;
const CHALLENGE_MS = 5 * 60_000;
const MAX_CHALLENGES = 5000;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const TRANSPORTS = new Set(["usb", "nfc", "ble", "smart-card", "hybrid", "internal"]);
// EdDSA, ES256 and RS256, in order of preference.
const ALGORITHMS = [-8, -7, -257];
const USER_PRESENT = 1, USER_VERIFIED = 4, BACKED_UP = 16, HAS_CREDENTIAL = 64;

export class PasskeyError extends Error {}

const sha256 = (value) => createHash("sha256").update(value).digest();

function bytes(value, limit = 4096) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length > limit) throw new PasskeyError("The passkey response is not valid.");
  return Buffer.from(value, "base64url");
}

function readClientData(value, type, origin) {
  const raw = bytes(value);
  let data;
  try { data = JSON.parse(raw.toString("utf8")); } catch { throw new PasskeyError("The passkey response is not valid."); }
  if (data?.type !== type || data.origin !== origin || data.crossOrigin === true || typeof data.challenge !== "string") throw new PasskeyError("The passkey response is not for this website.");
  return { raw, challenge: data.challenge };
}

function readAuthenticatorData(value, rpId) {
  const raw = bytes(value);
  if (raw.length < 37 || !raw.subarray(0, 32).equals(sha256(rpId))) throw new PasskeyError("The passkey response is not for this website.");
  const flags = raw[32];
  // A passkey replaces password and code, so the device must have checked the person.
  if (!(flags & USER_PRESENT) || !(flags & USER_VERIFIED)) throw new PasskeyError("Your device did not confirm it is you. Use your fingerprint, face or device PIN.");
  return { raw, flags, counter: raw.readUInt32BE(33) };
}

function readPublicKey(value, algorithm, coseKey) {
  let key;
  try { key = createPublicKey({ key: bytes(value), format: "der", type: "spki" }); } catch { throw new PasskeyError("This passkey type is not supported."); }
  const jwk = key.export({ format: "jwk" });
  const parts = algorithm === -7 && jwk.kty === "EC" && jwk.crv === "P-256" ? [jwk.x, jwk.y]
    : algorithm === -8 && jwk.kty === "OKP" && jwk.crv === "Ed25519" ? [jwk.x]
      : algorithm === -257 && jwk.kty === "RSA" && key.asymmetricKeyDetails.modulusLength >= 2048 ? [jwk.n]
        : null;
  // The browser converts the key for us; it must be the one inside the authenticator data.
  if (!parts || !parts.every((part) => coseKey.includes(Buffer.from(part, "base64url")))) throw new PasskeyError("This passkey type is not supported.");
  return key;
}

export function readRegistration(response, { origin, rpId }) {
  const client = readClientData(response?.clientDataJSON, "webauthn.create", origin);
  const data = readAuthenticatorData(response.authenticatorData, rpId);
  const id = bytes(response.id, 1400);
  if (!(data.flags & HAS_CREDENTIAL) || data.raw.length < 55) throw new PasskeyError("The passkey response is not valid.");
  const end = 55 + data.raw.readUInt16BE(53);
  if (!data.raw.subarray(55, end).equals(id)) throw new PasskeyError("The passkey response is not valid.");
  readPublicKey(response.publicKey, response.algorithm, data.raw.subarray(end));
  return {
    challenge: client.challenge,
    passkey: {
      id: id.toString("base64url"),
      publicKey: response.publicKey,
      algorithm: response.algorithm,
      counter: data.counter,
      transports: (Array.isArray(response.transports) ? response.transports : []).filter((item) => TRANSPORTS.has(item)),
      synced: Boolean(data.flags & BACKED_UP),
    },
  };
}

export function verifyAssertion(response, passkey, { origin, rpId }) {
  const client = readClientData(response?.clientDataJSON, "webauthn.get", origin);
  const data = readAuthenticatorData(response.authenticatorData, rpId);
  const key = createPublicKey({ key: Buffer.from(passkey.publicKey, "base64url"), format: "der", type: "spki" });
  const signed = Buffer.concat([data.raw, sha256(client.raw)]);
  let valid = false;
  try { valid = verify(passkey.algorithm === -8 ? null : "sha256", signed, key, bytes(response.signature)); } catch { valid = false; }
  if (!valid) throw new PasskeyError("This passkey could not be verified.");
  // Synced passkeys always report 0. A counter that goes back means a copied key.
  if ((data.counter || passkey.counter) && data.counter <= passkey.counter) throw new PasskeyError("This passkey could not be verified.");
  return { challenge: client.challenge, counter: data.counter };
}

// Challenges are used once, live five minutes and belong to one purpose.
export function createChallenges(now = Date.now) {
  const pending = new Map();
  return {
    create(purpose, owner = "") {
      if (pending.size >= MAX_CHALLENGES) for (const [key, value] of pending) if (value.expiresAt <= now()) pending.delete(key);
      if (pending.size >= MAX_CHALLENGES) pending.delete(pending.keys().next().value);
      const challenge = randomBytes(32).toString("base64url");
      pending.set(challenge, { purpose, owner, expiresAt: now() + CHALLENGE_MS });
      return challenge;
    },
    take(challenge, purpose, owner = "") {
      const value = pending.get(challenge);
      pending.delete(challenge);
      if (!value || value.purpose !== purpose || value.owner !== owner || value.expiresAt <= now()) throw new PasskeyError("This passkey request expired. Try again.");
    },
  };
}

const descriptors = (account) => (account.passkeys ?? []).map(({ id, transports }) => ({ type: "public-key", id, ...(transports?.length ? { transports } : {}) }));

/**
 * The JSON endpoints behind the passkey buttons.
 * `recent` says whether this session proved a strong sign-in in the last minutes.
 */
export function createPasskeyRoutes({ store, origin, json, body, verifyPassword, createRecoveryCodes, startSession, safeNext, permit }) {
  const rpId = new URL(origin).hostname;
  const site = { origin, rpId };
  const challenges = createChallenges();
  const fail = (res, status, message) => json(res, status, { error: "passkey", message });
  const signInOptions = (challenge, allowCredentials = []) => ({ challenge, rpId, allowCredentials, userVerification: "required", timeout: CHALLENGE_MS });

  // Checks the signature, then records the use on the live account in one step.
  async function signIn(response, purpose, owner, accountId = null) {
    const find = (state) => {
      for (const account of state.accounts) {
        if (accountId && account.id !== accountId) continue;
        const passkey = (account.passkeys ?? []).find((item) => item.id === response?.id);
        if (passkey) return { account, passkey };
      }
      return null;
    };
    const known = find(store.snapshot());
    if (!known) throw new PasskeyError("This passkey is not linked to a Panelavo account. It may have been removed.");
    const result = verifyAssertion(response, known.passkey, site);
    challenges.take(result.challenge, purpose, owner);
    return store.mutate((state) => {
      const live = find(state);
      if (!live || live.account.id !== known.account.id || live.passkey.publicKey !== known.passkey.publicKey || live.passkey.counter !== known.passkey.counter) throw new PasskeyError("This passkey could not be verified.");
      live.passkey.counter = result.counter;
      live.passkey.lastUsedAt = new Date().toISOString();
      return live.account;
    });
  }

  async function register(req, res, form, { record, session, recent }) {
    const strong = Boolean(record.mfa?.encryptedSecret || record.passkeys?.length);
    const owner = `${record.id}:${session.nonce}`;
    if (strong && !recent) return fail(res, 403, "Confirm it is you first, then add the passkey.");
    if (form.step === "options") {
      if ((record.passkeys?.length ?? 0) >= MAX_PASSKEYS) return fail(res, 409, `An account can have ${MAX_PASSKEYS} passkeys. Remove one first.`);
      if (!strong && !(await verifyPassword(form.currentPassword, record.passwordHash))) return fail(res, 401, "The current password is incorrect.");
      return json(res, 200, {
        challenge: challenges.create("register", owner),
        rp: { id: rpId, name: "Panelavo" },
        user: { id: Buffer.from(record.id.replaceAll("-", ""), "hex").toString("base64url"), name: record.username, displayName: record.displayName || record.username },
        pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        excludeCredentials: descriptors(record),
        attestation: "none",
        timeout: CHALLENGE_MS,
      });
    }
    const { challenge, passkey } = readRegistration(form.response, site);
    challenges.take(challenge, "register", owner);
    const name = (typeof form.name === "string" ? form.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "") || "Passkey";
    const recovery = createRecoveryCodes();
    let issued = false;
    const saved = await store.mutate((state) => {
      const live = state.accounts.find((item) => item.id === record.id && item.sessionVersion === session.sessionVersion);
      if (!live) throw new PasskeyError("Your account changed. Reload this page.");
      if (state.accounts.some((item) => item.passkeys?.some((known) => known.id === passkey.id))) throw new PasskeyError("This passkey is already in use.");
      // The password was checked for an account without strong sign-in. It must still be one.
      if (!strong && (live.mfa?.encryptedSecret || live.passkeys?.length)) throw new PasskeyError("Your account changed. Reload this page.");
      live.passkeys = [...(live.passkeys ?? []), { ...passkey, name, createdAt: new Date().toISOString(), lastUsedAt: null }];
      if (live.passkeys.length > MAX_PASSKEYS) throw new PasskeyError("Remove a passkey first.");
      if (!live.mfa) { live.mfa = { recoveryCodeHashes: recovery.hashes }; issued = true; }
      return live;
    });
    startSession(res, saved, session.nonce);
    return json(res, 200, { ok: true, ...(issued ? { recoveryCodes: recovery.codes } : {}) });
  }

  return {
    async handle(req, res, url, context) {
      const path = url.pathname;
      if (!["/login/passkey", "/account/passkeys/confirm", "/account/passkeys/add"].includes(path)) return false;
      if (req.method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
      if (req.headers.origin !== origin) { json(res, 403, { error: "invalid_origin" }); return true; }
      const form = await body(req, "json");
      try {
        if (!permit(`${context.record?.id ?? "login"}:${context.ip}`)) { fail(res, 429, "Too many attempts. Try again later."); return true; }
        if (path === "/login/passkey") {
          if (form.step === "options") json(res, 200, signInOptions(challenges.create("login")));
          else {
            const account = await signIn(form.response, "login", "");
            startSession(res, account);
            json(res, 200, { ok: true, next: safeNext(form.next) });
          }
          return true;
        }
        if (!context.record) { json(res, 401, { error: "unauthorized", message: "Sign in again." }); return true; }
        if (typeof form.csrf !== "string" || form.csrf !== context.csrf) { json(res, 403, { error: "csrf", message: "This page expired. Reload it and try again." }); return true; }
        if (path === "/account/passkeys/add") { await register(req, res, form, context); return true; }
        const owner = `${context.record.id}:${context.session.nonce}`;
        if (form.step === "options") json(res, 200, signInOptions(challenges.create("confirm", owner), descriptors(context.record)));
        else {
          startSession(res, await signIn(form.response, "confirm", owner, context.record.id), context.session.nonce);
          json(res, 200, { ok: true });
        }
      } catch (error) {
        if (!(error instanceof PasskeyError)) throw error;
        fail(res, 400, error.message);
      }
      return true;
    },
  };
}
