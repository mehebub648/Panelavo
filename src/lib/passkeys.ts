import { apiFetch } from "@/lib/api";
import type { PublicPasskey } from "@/server/auth/passkeys";

type Descriptor = { type: "public-key"; id: string; transports?: string[] };
type CreationOptions = Omit<
  PublicKeyCredentialCreationOptions,
  "challenge" | "user" | "excludeCredentials"
> & {
  challenge: string;
  user: { id: string; name: string; displayName: string };
  excludeCredentials: Descriptor[];
};
type RequestOptions = Omit<PublicKeyCredentialRequestOptions, "challenge"> & {
  challenge: string;
};

function toBytes(value: string) {
  const text = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function toText(buffer: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function assertSupported() {
  if (!window.PublicKeyCredential || !navigator.credentials)
    throw new Error("This browser does not support passkeys.");
}

/** Browser prompts fail with DOMException names; say what happened instead. */
export function passkeyErrorMessage(error: unknown) {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError")
    return "The passkey request was cancelled or took too long. Try again.";
  if (name === "InvalidStateError")
    return "This device already has a passkey for your account.";
  if (name === "SecurityError")
    return "Passkeys do not work on this address. Open the panel on its own domain.";
  return error instanceof Error && error.message
    ? error.message
    : "The passkey could not be used. Try again.";
}

export async function signInWithPasskey() {
  assertSupported();
  const options = await apiFetch<RequestOptions>("/api/auth/passkey", {
    body: { step: "options" },
  });
  const credential = (await navigator.credentials.get({
    publicKey: { ...options, challenge: toBytes(options.challenge) },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was chosen.");
  const response = credential.response as AuthenticatorAssertionResponse;
  await apiFetch("/api/auth/passkey", {
    body: {
      step: "finish",
      response: {
        id: toText(credential.rawId),
        clientDataJSON: toText(response.clientDataJSON),
        authenticatorData: toText(response.authenticatorData),
        signature: toText(response.signature),
      },
    },
  });
}

export async function addPasskey(input: {
  currentPassword: string;
  code?: string;
  name: string;
}) {
  assertSupported();
  const options = await apiFetch<CreationOptions>("/api/profile/passkeys", {
    body: {
      step: "options",
      currentPassword: input.currentPassword,
      ...(input.code ? { code: input.code } : {}),
    },
  });
  const credential = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((item) => ({
        type: item.type,
        id: toBytes(item.id),
        transports: item.transports as AuthenticatorTransport[] | undefined,
      })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was created.");
  const response = credential.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey?.();
  if (!publicKey)
    throw new Error(
      "This browser cannot save the passkey. Update it and try again.",
    );
  return apiFetch<PublicPasskey[]>("/api/profile/passkeys", {
    body: {
      step: "finish",
      name: input.name,
      response: {
        id: toText(credential.rawId),
        clientDataJSON: toText(response.clientDataJSON),
        authenticatorData: toText(response.getAuthenticatorData()),
        publicKey: toText(publicKey),
        algorithm: response.getPublicKeyAlgorithm(),
        transports: response.getTransports?.() ?? [],
      },
    },
  });
}

export function removePasskey(id: string) {
  return apiFetch<PublicPasskey[]>("/api/profile/passkeys", {
    method: "DELETE",
    body: { id },
  });
}
