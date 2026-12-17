import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { twoFactorSchema } from "@/schemas/auth";
import {
  createSession,
  destroySession,
  getSession,
} from "@/server/auth/session";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { reportBlockedSignIn } from "@/server/security/sign-in-alerts";
import { audit } from "@/server/security/log";
import { markCloudInterfaceSsoReady } from "@/server/cloud-interface/context";
import { panelavoReturnPath } from "@/server/auth/panelavo-sso";
import {
  assertWriteRequest,
  assertSecureAuthenticationRequest,
  clientKey,
  rateLimit,
} from "@/server/security/request";

async function handlePOST(request: NextRequest) {
  const requestId = randomUUID();
  let pending: Awaited<ReturnType<typeof getSession>> = null;
  try {
    assertWriteRequest(request);
    assertSecureAuthenticationRequest(request);
    try {
      rateLimit(`mfa:${clientKey(request)}`, 8, 10 * 60_000);
    } catch (error) {
      reportBlockedSignIn(clientKey(request), "two-factor");
      throw error;
    }
    pending = await getSession({ allowPending: true });
    if (!pending?.record.twoFactorPending)
      throw new AppError(
        "SESSION_EXPIRED",
        "The verification challenge has expired.",
        401,
      );
    // Each challenge gets a few guesses whatever address the request claims.
    rateLimit(`mfa-challenge:${pending.id}`, 5, 10 * 60_000);
    const input = twoFactorSchema.parse(await request.json());
    const result = await getCloudPanelClient().verifyTwoFactor({
      session: pending.record.cloudPanel,
      code: input.code,
    });
    if (result.status !== "authenticated")
      throw new AppError(
        "INVALID_TWO_FACTOR_CODE",
        "That verification code is not valid.",
        401,
      );
    await destroySession();
    const panelavo = pending.record.panelavoSsoPending;
    if (panelavo?.contextId) {
      if (!(await markCloudInterfaceSsoReady(panelavo.contextId, panelavo.linkId)))
        throw new AppError(
          "SESSION_EXPIRED",
          "The Panelavo Cloud launch has expired.",
          401,
        );
      audit("authentication.two_factor", "success", {
        requestId,
        user: result.user.username,
      });
      return ok({
        status: "authenticated",
        user: result.user,
        redirectTo: `https://panelavo.cloud/servers/${encodeURIComponent(panelavo.connectionId ?? "")}`,
      });
    }
    await createSession({
      cloudPanel: result.session,
      user: result.user,
      ...(panelavo ? { panelavoSsoLinkId: panelavo.linkId } : {}),
    });
    audit("authentication.two_factor", "success", {
      requestId,
      user: result.user.username,
    });
    const returnPath = panelavoReturnPath(panelavo?.returnPath);
    return ok({
      status: "authenticated",
      user: result.user,
      ...(returnPath ? { redirectTo: returnPath } : {}),
    });
  } catch (error) {
    if (
      pending?.record.twoFactorPending &&
      error instanceof AppError &&
      error.code === "SESSION_EXPIRED"
    )
      await destroySession();
    audit("authentication.two_factor", "failure", { requestId });
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
