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

const codeSchema = z
  .object({ o: z.string().max(300), i: z.string().uuid(), k: publicKeySchema })
  .strict();

export type PairingCode = { origin: string; id: string; publicKey: string };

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
      JSON.stringify({ o: code.origin, i: code.id, k: code.publicKey }),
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

/** Shown on both servers, so a person can see that they paired with each other. */
export function matchCode(id: string, targetKey: string, sourceKey: string) {
  const digest = createHash("sha256")
    .update(`${id}\n${targetKey}\n${sourceKey}`)
    .digest("hex")
    .toUpperCase();
  return `${digest.slice(0, 4)}-${digest.slice(4, 8)}`;
}
