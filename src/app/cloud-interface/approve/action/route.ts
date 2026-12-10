import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  CLOUD_INTERFACE_SESSION_COOKIE,
} from "@/lib/cloud-interface-cookie";
import { discardCloudInterfaceSession } from "@/server/auth/session";
import { verifyCloudInterfaceApprovalToken } from "@/server/cloud-interface/approval";
import {
  approveCloudInterfaceContext,
  discardCloudInterfaceContext,
  resolveCloudInterfaceContextForApproval,
} from "@/server/cloud-interface/context";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

function clearCloudCookies(response: NextResponse) {
  for (const name of [
    CLOUD_INTERFACE_CONTEXT_COOKIE,
    CLOUD_INTERFACE_SESSION_COOKIE,
  ])
    response.cookies.set(name, "", {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      partitioned: true,
      path: "/",
      maxAge: 0,
    });
}

async function handlePOST(request: Request) {
  const panelDomain = getPanelPublicDomain();
  const expectedOrigin = panelDomain ? `https://${panelDomain}` : null;
  if (!expectedOrigin || request.headers.get("origin") !== expectedOrigin)
    return NextResponse.json({ error: "Invalid request origin." }, { status: 403 });

  const cookieHeader = request.headers.get("cookie") ?? "";
  const cookieValue = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CLOUD_INTERFACE_CONTEXT_COOKIE}=`))
    ?.slice(CLOUD_INTERFACE_CONTEXT_COOKIE.length + 1);
  const context = await resolveCloudInterfaceContextForApproval(cookieValue);
  if (!context)
    return NextResponse.json(
      { error: "The cloud interface context is invalid or expired." },
      { status: 403 },
    );

  const form = await request.formData();
  const token = form.get("csrfToken");
  const decision = form.get("decision");
  if (
    typeof token !== "string" ||
    !verifyCloudInterfaceApprovalToken(context, token) ||
    !["approve", "deny"].includes(String(decision))
  )
    return NextResponse.json({ error: "Invalid approval request." }, { status: 403 });

  if (decision === "approve") {
    const approved = await approveCloudInterfaceContext(context.id);
    if (!approved)
      return NextResponse.json(
        { error: "The Panelavo Cloud connection is no longer active." },
        { status: 403 },
      );
    return NextResponse.redirect(
      new URL("/login?returnTo=/sites", expectedOrigin),
      303,
    );
  }

  await discardCloudInterfaceContext(context.id);
  await discardCloudInterfaceSession();
  const response = NextResponse.redirect(
    new URL("/cloud-interface/approve?denied=1", expectedOrigin),
    303,
  );
  clearCloudCookies(response);
  return response;
}

export const POST = withRequestScope(handlePOST);
