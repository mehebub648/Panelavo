import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { createSiteSchema } from "@/schemas/sites";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import { getRequestServerPublicIp } from "@/server/network/server-ip";
import { audit } from "@/server/security/log";
import { assertWriteRequest, rateLimit } from "@/server/security/request";
import { listSitesWithHealth } from "@/server/health/site-health";
import { createManagedSite } from "@/server/sites/site-service";

async function handleGET() {
  const requestId = randomUUID();
  try {
    const session = await requireUser();
    return ok({
      sites: await listSitesWithHealth(panelActorFromSession(session)),
    });
  } catch (error) {
    void audit("sites.list", "failure", { requestId });
    return fail(error);
  }
}

async function handlePOST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    assertWriteRequest(request);
    const session = await requireUser();
    rateLimit(`site-create:${session.user.id}`, 5, 10 * 60_000);
    const input = createSiteSchema.parse(await request.json());
    const result = await createManagedSite(
      panelActorFromSession(session),
      input,
      { serverIp: await getRequestServerPublicIp(request) },
    );
    void audit("sites.create", "success", {
      requestId,
      user: session.user.username,
      siteType: input.type,
      domain: result.site.domain,
      siteId: result.site.meta.id,
    });
    return ok(result, { status: 201 });
  } catch (error) {
    void audit("sites.create", "failure", { requestId });
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
