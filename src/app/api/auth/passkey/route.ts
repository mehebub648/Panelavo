import { withRequestScope } from "@/server/request-scope";
import { randomBytes, randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { passkeySignInSchema } from "@/schemas/auth";
import {
  beginPasskeySignIn,
  finishPasskeySignIn,
  PASSKEY_CHALLENGE_SECONDS,
  passkeyUsername,
} from "@/server/auth/passkeys";
import {
  assertCloudInterfaceAuthenticationAllowed,
  createSession,
  destroySession,
} from "@/server/auth/session";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { audit } from "@/server/security/log";
import {
  assertSecureAuthenticationRequest,
  assertWriteRequest,
  clientKey,
  rateLimit,
} from "@/server/security/request";
import { reportBlockedSignIn } from "@/server/security/sign-in-alerts";

// Ties a sign-in challenge to the browser that asked for it. Passkeys need
// HTTPS, so the cookie can always be Secure and host-only.
const BROWSER_COOKIE = "__Host-panelavo_passkey";
const BROWSER_ID = /^[A-Za-z0-9_-]{43}$/;

async function browserId(renew: boolean) {
  const jar = await cookies();
  const known = jar.get(BROWSER_COOKIE)?.value;
  const current = known && BROWSER_ID.test(known) ? known : undefined;
  const id = current ?? (renew ? randomBytes(32).toString("base64url") : "");
  if (renew)
    jar.set(BROWSER_COOKIE, id, {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: PASSKEY_CHALLENGE_SECONDS,
    });
  return id;
}

async function handlePOST(request: NextRequest) {
  const requestId = randomUUID();
  let passkeyId: string | undefined;
  try {
    assertWriteRequest(request);
    assertSecureAuthenticationRequest(request);
    const input = passkeySignInSchema.parse(await request.json());
    const host = request.headers.get("host");
    if (input.step === "options") {
      // Opening the prompt proves nothing, so it has its own wider budget.
      rateLimit(`passkey-options:${clientKey(request)}`, 30, 15 * 60_000);
      await assertCloudInterfaceAuthenticationAllowed();
      return ok(beginPasskeySignIn(host, await browserId(true)));
    }
    try {
      rateLimit(`login-passkey:${clientKey(request)}`, 10, 15 * 60_000);
    } catch (error) {
      reportBlockedSignIn(clientKey(request), "passkey");
      throw error;
    }
    passkeyId = input.response.id;
    await assertCloudInterfaceAuthenticationAllowed();
    const browser = await browserId(false);
    if (!browser)
      throw new AppError(
        "INVALID_CREDENTIALS",
        "This passkey request expired. Try again.",
        401,
      );
    const result = await finishPasskeySignIn({
      host,
      browser,
      response: input.response,
    });
    await destroySession();
    await createSession({
      cloudPanel: result.cloudPanel,
      user: result.user,
      passkeyId: result.passkeyId,
    });
    audit("authentication.passkey", "success", {
      requestId,
      user: result.user.username,
    });
    return ok({ status: "authenticated", user: result.user });
  } catch (error) {
    const user = passkeyId
      ? await passkeyUsername(passkeyId).catch(() => undefined)
      : undefined;
    audit("authentication.passkey", "failure", {
      requestId,
      ...(user ? { user } : {}),
      address: clientKey(request),
      errorCode:
        error instanceof AppError
          ? error.code
          : error instanceof Error
            ? error.name
            : "unknown",
    });
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
