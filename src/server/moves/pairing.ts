import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { z } from "zod";
import { AppError } from "@/server/cloudpanel/errors";
import { parsePublicOrigin } from "@/server/network/public-origin";

const CODE_PREFIX = "pvmove1.";
// Binds a signature to this message type, so it can never be reused elsewhere.
const OFFER_CONTEXT = "panelavo-site-move-offer-v1\n";

/** A raw Ed25519 public key: 32 bytes, base64url. */
export const publicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** An OpenSSH Ed25519 public key or host key, without a comment. */
export const sshKeySchema = z
  .string()
  .regex(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/);

const codeSchema = z
  .object({
    o: z.string().max(300),
    i: z.string().uuid(),
    k: publicKeySchema,
    s: sshKeySchema,
  })
  .strict();

export type PairingCode = {
  origin: string;
  id: string;
  publicKey: string;
  /** The key the new server will connect with. */
  sshKey: string;
};

export function newMoveKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x as string,
    privateKey: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
  };
}

export function encodePairingCode(code: PairingCode) {
  return (
    CODE_PREFIX +
    Buffer.from(
      JSON.stringify({
        o: code.origin,
        i: code.id,
        k: code.publicKey,
        s: code.sshKey,
      }),
    ).toString("base64url")
  );
}

export function decodePairingCode(value: string): PairingCode {
  const text = value.trim();
  try {
    if (!text.startsWith(CODE_PREFIX) || text.length > 1000)
      throw new Error("Not a move code");
    const code = codeSchema.parse(
      JSON.parse(
        Buffer.from(text.slice(CODE_PREFIX.length), "base64url").toString(
          "utf8",
        ),
      ),
    );
    return {
      origin: parsePublicOrigin(code.o),
      id: code.i,
      publicKey: code.k,
      sshKey: code.s,
    };
  } catch {
    throw new AppError(
      "INVALID_REQUEST",
      "This is not a valid move code. Copy the whole code from the new server.",
      400,
    );
  }
}

export function signOffer(payload: string, privateKey: string) {
  return sign(
    null,
    Buffer.from(OFFER_CONTEXT + payload),
    createPrivateKey({
      key: Buffer.from(privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    }),
  ).toString("base64url");
}

export function verifyOffer(
  payload: string,
  signature: string,
  publicKey: string,
) {
  try {
    return verify(
      null,
      Buffer.from(OFFER_CONTEXT + payload),
      createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: publicKey },
        format: "jwk",
      }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

/**
 * Shown on the old server and typed on the new one, so that a person confirms
 * that the two servers paired with each other. It covers every key both sides
 * trust from then on.
 */
export function matchCode(pairing: {
  id: string;
  targetKey: string;
  targetSshKey: string;
  sourceKey: string;
  sourceHostKey: string;
}) {
  const { id, targetKey, targetSshKey, sourceKey, sourceHostKey } = pairing;
  const digest = createHash("sha256")
    .update(
      [id, targetKey, targetSshKey, sourceKey, sourceHostKey].join("\n"),
    )
    .digest("hex")
    .toUpperCase();
  return digest.slice(0, 16).match(/.{4}/g)!.join("-");
}

/** Compares a typed match code; spaces, dashes and case do not matter. */
export function sameMatchCode(typed: string, expected: string) {
  const plain = (value: string) =>
    value.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return plain(typed) === plain(expected);
}
