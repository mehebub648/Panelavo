import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createSession, TWO_FACTOR_CHALLENGE_SECONDS } from "@/server/auth/session";
import {
  completePanelavoSso,
  PanelavoSsoConnectionError,
  panelavoReturnPath,
} from "@/server/auth/panelavo-sso";
import {
  consumePanelavoSsoTransaction,
  PANELAVO_SSO_TRANSACTION_COOKIE,
} from "@/server/auth/panelavo-sso-store";
import {
  loadContext,
  markCloudInterfaceSsoReady,
} from "@/server/cloud-interface/context";
import { AppError } from "@/server/cloudpanel/errors";
import { audit } from "@/server/security/log";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

function clearTransaction(response: NextResponse) {
  response.cookies.set(PANELAVO_SSO_TRANSACTION_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return response;
}

function cloudRedirect(connectionId: string) {
  return `https://panelavo.cloud/servers/${encodeURIComponent(connectionId)}`;
}

function loginResult(
  nativeOrigin: string | null,
  reason: "failed" | "unlinked" | "reconnect",
  connectionId?: string,
) {
  const url = new URL(
    "/panelavo-login",
    nativeOrigin ?? "https://panelavo.cloud",
  );
  url.searchParams.set("reason", reason);
  if (connectionId) url.searchParams.set("connection", connectionId);
  return clearTransaction(NextResponse.redirect(url));
}

async function handleGET(request: Request) {
  const url = new URL(request.url);
  const panelDomain = getPanelPublicDomain();
  const nativeOrigin = panelDomain ? `https://${panelDomain}` : null;
  try {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const jar = await cookies();
    const cookieState = jar.get(PANELAVO_SSO_TRANSACTION_COOKIE)?.value;
    if (
      url.searchParams.get("error") === "access_denied" &&
      state && cookieState === state
    ) {
      const transaction = await consumePanelavoSsoTransaction(state);
      if (transaction?.nativeOrigin === nativeOrigin)
        return loginResult(nativeOrigin, "reconnect", transaction.connectionId);
    }
    if (!code || !state || url.searchParams.has("error"))
      throw new AppError("FORBIDDEN", "Panelavo login was cancelled.", 403);
    const result = await completePanelavoSso({
      code,
      state,
      cookieState,
    });
    if (result.transaction.intent === "link")
      return clearTransaction(
        NextResponse.redirect(
          `${result.transaction.nativeOrigin}/profile?panelavo=linked`,
        ),
      );

    const context = result.transaction.contextId
      ? await loadContext(result.transaction.contextId)
      : null;
    if (result.transaction.contextId && !context)
      throw new AppError("FORBIDDEN", "The cloud panel launch has expired.", 403);
    if (
      context &&
      (context.userId !== result.link.localUserId ||
        context.connectionId !== result.link.connectionId ||
        context.grantId !== result.link.grantId)
    )
      throw new AppError("FORBIDDEN", "Panelavo login does not match this server view.", 403);

    if (result.user.mfa) {
      await createSession(
        {
          cloudPanel: { ...result.cloudPanel, pendingTwoFactor: true },
          twoFactorPending: true,
          panelavoSsoLinkId: result.link.id,
          panelavoSsoPending: {
            linkId: result.link.id,
            ...(context ? { contextId: context.id } : {}),
            ...(context?.connectionId
              ? { connectionId: context.connectionId }
              : {}),
            ...(!context && result.transaction.returnPath
              ? { returnPath: result.transaction.returnPath }
              : {}),
          },
        },
        {
          maxAgeSeconds: TWO_FACTOR_CHALLENGE_SECONDS,
          cookieScope: "normal",
        },
      );
      return clearTransaction(
        NextResponse.redirect(
          `${result.transaction.nativeOrigin}/login?reason=panelavo-mfa`,
        ),
      );
    }

    if (context) {
      if (!(await markCloudInterfaceSsoReady(context.id, result.link.id)))
        throw new AppError("FORBIDDEN", "The cloud panel launch has expired.", 403);
      return clearTransaction(
        NextResponse.redirect(cloudRedirect(result.link.connectionId)),
      );
    }
    await createSession(
      {
        cloudPanel: result.cloudPanel,
        user: result.user,
        panelavoSsoLinkId: result.link.id,
      },
      { cookieScope: "normal" },
    );
    // A Panelavo Cloud sign-in skips the local password, so it is recorded.
    audit("authentication.panelavo_sso", "success", {
      user: result.user.username,
      linkId: result.link.id,
    });
    return clearTransaction(
      NextResponse.redirect(
        `${result.transaction.nativeOrigin}${panelavoReturnPath(result.transaction.returnPath) ?? "/sites"}`,
      ),
    );
  } catch (error) {
    audit("authentication.panelavo_sso", "failure", {
      errorCode: error instanceof AppError ? error.code : error instanceof Error ? error.name : "unknown",
    });
    if (error instanceof PanelavoSsoConnectionError)
      return loginResult(nativeOrigin, "reconnect", error.connectionId);
    const reason = error instanceof AppError && error.message.includes("not linked")
      ? "unlinked"
      : "failed";
    return loginResult(nativeOrigin, reason);
  }
}

export const GET = withRequestScope(handleGET);
