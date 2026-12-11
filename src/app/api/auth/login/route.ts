import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { loginSchema } from "@/schemas/auth";
import {
  assertCloudInterfaceAuthenticationAllowed,
  createSession,
  destroySession,
  TWO_FACTOR_CHALLENGE_SECONDS,
} from "@/server/auth/session";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { audit } from "@/server/security/log";
import {
  assertWriteRequest,
  assertSecureAuthenticationRequest,
  clientKey,
  rateLimit,
} from "@/server/security/request";
import { fail, ok } from "@/server/http";
import { reportBlockedSignIn } from "@/server/security/sign-in-alerts";

async function handlePOST(request: NextRequest) {
  const requestId = randomUUID();
  let attemptedUser: string | undefined;
  try {
    assertWriteRequest(request);
    assertSecureAuthenticationRequest(request);
    try {
      rateLimit(`login:${clientKey(request)}`, 10, 15 * 60_000);
    } catch (error) {
      reportBlockedSignIn(clientKey(request), "password");
      throw error;
    }
    const input = loginSchema.parse(await request.json());
    // The address limit alone does not stop a local process that varies the
    // forwarded address, so each account also has its own budget.
    rateLimit(`login-account:${input.username.trim().toLowerCase()}`, 20, 15 * 60_000);
    attemptedUser = input.username.trim().slice(0, 64);
    await assertCloudInterfaceAuthenticationAllowed();
    await destroySession();
    const result = await getCloudPanelClient().login(input);
    if (result.status === "two-factor-required") {
      await createSession(
        {
          cloudPanel: result.session,
          twoFactorPending: true,
        },
        {
          maxAgeSeconds: TWO_FACTOR_CHALLENGE_SECONDS,
        },
      );
      audit("authentication.challenge", "success", {
        requestId,
        user: input.username,
      });
      return ok({ status: "two-factor-required" });
    }
    await createSession({ cloudPanel: result.session, user: result.user });
    audit("authentication.login", "success", {
      requestId,
      user: result.user.username,
    });
    return ok({ status: "authenticated", user: result.user });
  } catch (error) {
    audit("authentication.login", "failure", {
      requestId,
      ...(attemptedUser ? { user: attemptedUser } : {}),
      address: clientKey(request),
      errorCode:
        error instanceof AppError ? error.code : error instanceof Error ? error.name : "unknown",
    });
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
