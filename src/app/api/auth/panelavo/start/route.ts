import { withRequestScope } from "@/server/request-scope";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  CLOUD_INTERFACE_SESSION_COOKIE,
} from "@/lib/cloud-interface-cookie";
import { requireUser } from "@/server/auth/require-user";
import { beginPanelavoSso } from "@/server/auth/panelavo-sso";
import { PANELAVO_SSO_TRANSACTION_COOKIE } from "@/server/auth/panelavo-sso-store";
import { loadContext } from "@/server/cloud-interface/context";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import {
  assertSecureAuthenticationRequest,
  assertWriteRequest,
  clientKey,
  rateLimit,
} from "@/server/security/request";

function redirectWithTransaction(
  result: Awaited<ReturnType<typeof beginPanelavoSso>>,
  request: NextRequest,
  clearCloudBoundary: boolean,
) {
  const response = NextResponse.redirect(result.authorizationUrl);
  response.cookies.set(PANELAVO_SSO_TRANSACTION_COOKIE, result.state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: result.maxAge,
  });
  if (clearCloudBoundary) {
    for (const name of [
      CLOUD_INTERFACE_CONTEXT_COOKIE,
      CLOUD_INTERFACE_SESSION_COOKIE,
    ]) {
      if (!request.cookies.has(name)) continue;
      response.cookies.set(name, "", {
        httpOnly: true,
        secure: true,
        sameSite: "none",
        partitioned: true,
        path: "/",
        maxAge: 0,
      });
    }
  }
  return response;
}

async function handleGET(request: NextRequest) {
  try {
    assertSecureAuthenticationRequest(request);
    rateLimit(`panelavo-sso-login:${clientKey(request)}`, 30, 15 * 60_000);
    if (request.nextUrl.searchParams.has("intent"))
      throw new AppError(
        "INVALID_REQUEST",
        "Account linking must be started explicitly from your profile.",
        405,
      );
    const contextId = request.nextUrl.searchParams.get("context");
    const selectedConnection = request.nextUrl.searchParams.get("connection");
    const connectionId = selectedConnection
      ? z.string().uuid().parse(selectedConnection)
      : undefined;
    const context = contextId ? await loadContext(contextId) : null;
    if (contextId && !context)
      throw new AppError(
        "SESSION_EXPIRED",
        "The Panelavo Cloud launch is invalid or expired.",
        401,
      );
    if (
      context &&
      connectionId &&
      context.connectionId !== connectionId
    )
      throw new AppError(
        "FORBIDDEN",
        "The selected Panelavo connection does not match this launch.",
        403,
      );
    return redirectWithTransaction(
      await beginPanelavoSso({
        intent: "login",
        ...(context ? { context } : {}),
        ...(!context && connectionId ? { connectionId } : {}),
        ...(!context
          ? { returnPath: request.nextUrl.searchParams.get("path") ?? undefined }
          : {}),
      }),
      request,
      !context,
    );
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    assertSecureAuthenticationRequest(request);
    rateLimit(`panelavo-sso-link:${clientKey(request)}`, 6, 15 * 60_000);
    const { currentPassword } = z
      .object({ currentPassword: z.string().min(1).max(1024) })
      .strict()
      .parse(await request.json());
    const session = await requireUser({ allowDuringUpdate: true });
    await getCloudPanelClient().verifyPassword(
      session.record.cloudPanel,
      currentPassword,
    );
    const result = await beginPanelavoSso({
      intent: "link",
      localUser: session.user,
    });
    const response = ok({ authorizationUrl: result.authorizationUrl });
    response.cookies.set(PANELAVO_SSO_TRANSACTION_COOKIE, result.state, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: result.maxAge,
    });
    return response;
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
