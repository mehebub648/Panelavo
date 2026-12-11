import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { authenticateApiToken } from "@/server/auth/api-tokens";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { audit, auditContext } from "@/server/security/log";
import { rateLimit } from "@/server/security/request";
import { WRITE_ONLY_SITE_SECTIONS } from "@/lib/site-sections";
import type { PanelActor } from "@/server/auth/site-access";
import {
  getSiteSectionForActor,
  manageSiteSectionForActor,
} from "@/server/sites/site-section-service";

function panelActor(
  actor: Awaited<ReturnType<typeof authenticateApiToken>>,
): PanelActor {
  return {
    user: actor.user,
    cloudPanel: actor.cloudPanel,
    authentication: "api-token",
    credentialId: actor.id,
  };
}

async function handleGET(
  request: NextRequest,
  { params }: { params: Promise<{ domain: string; section: string }> },
) {
  try {
    const { domain, section } = await params;
    if (section === "terminal")
      throw new AppError(
        "FORBIDDEN",
        "The automation API does not expose Terminal.",
        403,
      );
    const actor = await authenticateApiToken(
      request,
      WRITE_ONLY_SITE_SECTIONS.has(section) ? "sites:write" : "sites:read",
    );
    rateLimit(`api-token:${actor.id}`, 120, 60_000);
    return ok(
      await getSiteSectionForActor(
        panelActor(actor),
        decodeURIComponent(domain),
        section,
      ),
    );
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(
  request: NextRequest,
  { params }: { params: Promise<{ domain: string; section: string }> },
) {
  const requestId = randomUUID();
  let actor: Awaited<ReturnType<typeof authenticateApiToken>> | undefined;
  let decodedDomain: string | undefined;
  let section: string | undefined;
  try {
    actor = await authenticateApiToken(request, "sites:write");
    rateLimit(`api-token:${actor.id}`, 30, 60_000);
    const route = await params;
    section = route.section;
    if (section === "terminal")
      throw new AppError(
        "FORBIDDEN",
        "The automation API does not expose Terminal.",
        403,
      );
    decodedDomain = decodeURIComponent(route.domain);
    const data = await manageSiteSectionForActor(
      panelActor(actor),
      decodedDomain,
      section,
      await request.json(),
    );
    await audit(
      "sites.section.mutated",
      "success",
      auditContext({
        request,
        requestId,
        actor: actor.user,
        target: { type: "site", id: decodedDomain },
        details: { channel: "api", credentialId: actor.id, section },
      }),
    );
    return ok(data);
  } catch (error) {
    await audit(
      "sites.section.mutated",
      "failure",
      auditContext({
        request,
        requestId,
        actor: actor?.user,
        target: {
          type: "site",
          ...(decodedDomain ? { id: decodedDomain } : {}),
        },
        error,
        details: {
          channel: "api",
          ...(actor ? { credentialId: actor.id } : {}),
          ...(section ? { section } : {}),
        },
      }),
    );
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
