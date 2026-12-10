import { createHmac, timingSafeEqual } from "node:crypto";
import { appSecret } from "@/server/auth/session";
import type { CloudInterfaceContext } from "./context";

function signature(context: Pick<CloudInterfaceContext, "id" | "expiresAt">) {
  return createHmac("sha256", appSecret())
    .update(`cloud-interface-consent\0${context.id}\0${context.expiresAt}`)
    .digest("base64url");
}

export function createCloudInterfaceApprovalToken(
  context: Pick<CloudInterfaceContext, "id" | "expiresAt">,
) {
  return signature(context);
}

export function verifyCloudInterfaceApprovalToken(
  context: Pick<CloudInterfaceContext, "id" | "expiresAt">,
  token: string,
) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const expected = Buffer.from(signature(context));
  const received = Buffer.from(token);
  return (
    expected.length === received.length && timingSafeEqual(expected, received)
  );
}
