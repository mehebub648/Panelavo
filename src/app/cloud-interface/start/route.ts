import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  CLOUD_INTERFACE_SESSION_COOKIE,
  signCloudInterfaceCookie,
  verifyCloudInterfaceCookie,
} from "@/lib/cloud-interface-cookie";
import {
  appSecret,
  discardCloudInterfaceSession,
} from "@/server/auth/session";
import {
  consumeTicket,
  discardCloudInterfaceContext,
} from "@/server/cloud-interface/context";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

async function handleGET(request: Request) {
  const url = new URL(request.url);
  const panelDomain = getPanelPublicDomain();
  if (!panelDomain)
    return NextResponse.json(
      { error: "This server has no verified public Panelavo address." },
      { status: 503 },
    );
  const panelOrigin = `https://${panelDomain}`;
  const ticket = url.searchParams.get("ticket") ?? "";
  const context = await consumeTicket(ticket);
  if (!context)
    return NextResponse.json(
      { error: "This Panelavo Cloud launch link is invalid or expired." },
      { status: 400 },
    );

  const cookieHeader = request.headers.get("cookie") ?? "";
  const existingValue = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CLOUD_INTERFACE_CONTEXT_COOKIE}=`))
    ?.slice(CLOUD_INTERFACE_CONTEXT_COOKIE.length + 1);
  const existing = await verifyCloudInterfaceCookie(
    existingValue,
    appSecret(),
  );
  const contextChanged = existing?.id !== context.id;
  if (contextChanged) {
    await discardCloudInterfaceSession();
    if (existing?.id) await discardCloudInterfaceContext(existing.id);
  }

  const response = NextResponse.redirect(
    new URL(
      context.approvedAt ? "/cloud-interface/sso-complete" : "/cloud-interface/approve",
      panelOrigin,
    ),
  );
  response.cookies.set(
    CLOUD_INTERFACE_CONTEXT_COOKIE,
    await signCloudInterfaceCookie(
      context.id,
      context.expiresAt,
      appSecret(),
    ),
    {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      partitioned: true,
      path: "/",
      expires: new Date(context.expiresAt),
    },
  );
  if (contextChanged)
    response.cookies.set(CLOUD_INTERFACE_SESSION_COOKIE, "", {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      partitioned: true,
      path: "/",
      maxAge: 0,
    });
  return response;
}

export const GET = withRequestScope(handleGET);
