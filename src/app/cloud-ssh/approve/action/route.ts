import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import { panelActorFromSession } from "@/server/auth/site-access";
import { requireUser } from "@/server/auth/require-user";
import { decideCloudSshAuthorization } from "@/server/cloud-ssh";
import { AppError } from "@/server/cloudpanel/errors";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

function continueUrl(origin: string, id: string, token: string) {
  const url = new URL("/cloud-ssh/continue", origin);
  url.searchParams.set("id", id);
  url.searchParams.set("token", token);
  return url;
}

async function handlePOST(request: Request) {
  const panelDomain = getPanelPublicDomain();
  const expectedOrigin = panelDomain ? `https://${panelDomain}` : null;
  if (!expectedOrigin || request.headers.get("origin") !== expectedOrigin)
    return NextResponse.json({ error: "Invalid request origin." }, { status: 403 });
  const form = await request.formData();
  const id = form.get("id");
  const token = form.get("token");
  const decision = form.get("decision");
  if (
    typeof id !== "string" ||
    typeof token !== "string" ||
    (decision !== "approve" && decision !== "deny")
  )
    return NextResponse.json({ error: "Invalid approval request." }, { status: 400 });
  try {
    const session = await requireUser();
    await decideCloudSshAuthorization(panelActorFromSession(session), {
      id,
      token,
      decision,
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "SESSION_EXPIRED")
      return NextResponse.redirect(continueUrl(expectedOrigin, id, token), 303);
    if (error instanceof AppError && error.status >= 400 && error.status < 500)
      return NextResponse.redirect(
        new URL("/cloud-ssh/approve?expired=1", expectedOrigin),
        303,
      );
    throw error;
  }
  return NextResponse.redirect(
    new URL(`/cloud-ssh/approve?done=${decision === "approve" ? "approved" : "denied"}`, expectedOrigin),
    303,
  );
}

export const POST = withRequestScope(handlePOST);
