import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { CLOUD_INTERFACE_CONTEXT_COOKIE } from "@/lib/cloud-interface-cookie";
import { createSession } from "@/server/auth/session";
import {
  getPanelavoSsoLink,
} from "@/server/auth/panelavo-sso-store";
import { resolvePanelavoSsoLinkSession } from "@/server/auth/panelavo-sso";
import {
  consumeCloudInterfaceSsoReady,
  resolveCloudInterfaceContext,
} from "@/server/cloud-interface/context";
import { loadRegistrationState } from "@/server/registration/store";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

async function handleGET() {
  const domain = getPanelPublicDomain();
  if (!domain) return new Response("Panel address unavailable", { status: 503 });
  const origin = `https://${domain}`;
  const jar = await cookies();
  const context = await resolveCloudInterfaceContext(
    jar.get(CLOUD_INTERFACE_CONTEXT_COOKIE)?.value,
  );
  if (!context) return NextResponse.redirect(`${origin}/login`);
  const ready = await consumeCloudInterfaceSsoReady(context.id);
  if (!ready) return NextResponse.redirect(`${origin}/sites`);
  const [link, registration] = await Promise.all([
    getPanelavoSsoLink(ready.linkId),
    loadRegistrationState(),
  ]);
  if (!link || !registration.installationId)
    return NextResponse.redirect(`${origin}/login?reason=session-expired`);
  const live = await resolvePanelavoSsoLinkSession(link, {
    userId: context.userId,
    installationId: registration.installationId,
    connectionId: context.connectionId,
    grantId: context.grantId,
  });
  if (!live)
    return NextResponse.redirect(`${origin}/login?reason=session-expired`);
  await createSession({
    cloudPanel: live.cloudPanel,
    user: live.user,
    panelavoSsoLinkId: link.id,
  });
  return NextResponse.redirect(`${origin}/sites`);
}

export const GET = withRequestScope(handleGET);
