export const CLOUD_INTERFACE_CONTEXT_COOKIE =
  "__Host-panelavo_cloud_context";
export const CLOUD_INTERFACE_SESSION_COOKIE =
  "__Host-panelavo_cloud_session";

type CloudInterfaceCookiePayload = {
  id: string;
  expiresAt: number;
};

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/u, "");
}

function base64UrlDecode(value: string) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + padding);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signCloudInterfaceCookie(
  id: string,
  expiresAt: number,
  secret: string,
) {
  if (!id || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
    throw new Error("Cannot sign an invalid cloud interface context.");
  const encodedPayload = base64UrlEncode(
    encoder.encode(JSON.stringify({ id, expiresAt })),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      encoder.encode(encodedPayload),
    ),
  );
  return `v1.${encodedPayload}.${base64UrlEncode(signature)}`;
}

export async function verifyCloudInterfaceCookie(
  token: string | undefined,
  secret: string,
): Promise<CloudInterfaceCookiePayload | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const payloadBytes = base64UrlDecode(parts[1]);
  const signature = base64UrlDecode(parts[2]);
  if (!payloadBytes || !signature) return null;
  const authentic = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    signature,
    encoder.encode(parts[1]),
  );
  if (!authentic) return null;
  try {
    const payload = JSON.parse(
      new TextDecoder().decode(payloadBytes),
    ) as Partial<CloudInterfaceCookiePayload>;
    if (
      typeof payload.id !== "string" ||
      !payload.id ||
      !Number.isSafeInteger(payload.expiresAt) ||
      (payload.expiresAt ?? 0) <= Date.now()
    )
      return null;
    return { id: payload.id, expiresAt: payload.expiresAt! };
  } catch {
    return null;
  }
}
