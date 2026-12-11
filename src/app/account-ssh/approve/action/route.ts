import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import { panelActorFromSession } from "@/server/auth/site-access";
import { requireUser } from "@/server/auth/require-user";
import { decideAccountSshAuthorization } from "@/server/account-ssh";
import { AppError } from "@/server/cloudpanel/errors";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { rateLimit } from "@/server/security/request";

async function handlePOST(request: Request) {
  const panelDomain = getPanelPublicDomain();
  const origin = panelDomain ? `https://${panelDomain}` : null;
  if (!origin || request.headers.get("origin") !== origin) return NextResponse.json({ error: "Invalid request origin." }, { status: 403 });
  const form = await request.formData();
  const id = form.get("id"), token = form.get("token"), decision = form.get("decision"), rootConfirmation = form.get("rootConfirmation"), currentPassword = form.get("currentPassword"), twoFactorCode = form.get("twoFactorCode");
  if (typeof id !== "string" || typeof token !== "string" || (decision !== "approve" && decision !== "deny")) return NextResponse.json({ error: "Invalid approval request." }, { status: 400 });
  try {
    const session = await requireUser();
    if (decision === "approve") {
      rateLimit(`account-ssh:approve:${session.user.id}`, 8, 15 * 60_000);
      if (session.record.panelavoSsoLinkId || typeof currentPassword !== "string" || !currentPassword || typeof twoFactorCode !== "string" || !twoFactorCode)
        throw new AppError("FORBIDDEN", "Sign in locally and confirm your password and MFA code before approving SSH.", 403);
      if (!session.user.mfa)
        throw new AppError("FORBIDDEN", "Enable MFA on this local Super Admin account before approving SSH.", 403);
      const client = getCloudPanelClient();
      await client.verifyPassword(session.record.cloudPanel, currentPassword);
      const verified = await client.verifyTwoFactor({ session: session.record.cloudPanel, code: twoFactorCode });
      if (verified.status !== "authenticated" || String(verified.user.id) !== String(session.user.id))
        throw new AppError("FORBIDDEN", "The local authentication confirmation did not match this account.", 403);
    }
    await decideAccountSshAuthorization(panelActorFromSession(session), { id, token, decision, ...(typeof rootConfirmation === "string" ? { rootConfirmation } : {}) });
  } catch (error) {
    if (error instanceof AppError && error.code === "SESSION_EXPIRED") return NextResponse.redirect(new URL(`/account-ssh/continue?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`, origin), 303);
    if (error instanceof AppError && error.status >= 400 && error.status < 500) return NextResponse.redirect(new URL("/account-ssh/approve?expired=1", origin), 303);
    throw error;
  }
  return NextResponse.redirect(new URL(`/account-ssh/approve?done=${decision === "approve" ? "approved" : "denied"}`, origin), 303);
}

export const POST = withRequestScope(handlePOST);
