import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { updateSiteSchema } from "@/schemas/sites";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import { getRequestServerPublicIp } from "@/server/network/server-ip";
import { assertWriteRequest } from "@/server/security/request";
import { audit, auditContext } from "@/server/security/log";
import {
  deleteManagedSite,
  updateManagedSite,
} from "@/server/sites/site-service";

type Context = { params: Promise<{ domain: string }> };

async function handlePATCH(request: NextRequest, context: Context) {
  const requestId = randomUUID();
  let session: Awaited<ReturnType<typeof requireUser>> | undefined;
  let domain: string | undefined;
  try {
    assertWriteRequest(request);
    domain = decodeURIComponent((await context.params).domain);
    session = await requireUser();
    const result = await updateManagedSite(
      panelActorFromSession(session),
      domain,
      updateSiteSchema.parse(await request.json()),
    );
    await audit(
      "sites.updated",
      "success",
      auditContext({
        request,
        requestId,
        actor: session.user,
        target: { type: "site", id: domain },
        details: { channel: "browser", credentialId: session.id },
      }),
    );
    return ok(result);
  } catch (error) {
    await audit(
      "sites.updated",
      "failure",
      auditContext({
        request,
        requestId,
        actor: session?.user,
        target: { type: "site", ...(domain ? { id: domain } : {}) },
        error,
        details: {
          channel: "browser",
          ...(session ? { credentialId: session.id } : {}),
        },
      }),
    );
    return fail(error);
  }
}

async function handleDELETE(request: NextRequest, context: Context) {
  const requestId = randomUUID();
  let session: Awaited<ReturnType<typeof requireUser>> | undefined;
  let domain: string | undefined;
  try {
    assertWriteRequest(request);
    domain = decodeURIComponent((await context.params).domain);
    session = await requireUser();
    const result = await deleteManagedSite(
      panelActorFromSession(session),
      domain,
      { serverIp: await getRequestServerPublicIp(request) },
    );
    await audit(
      "sites.deleted",
      "success",
      auditContext({
        request,
        requestId,
        actor: session.user,
        target: { type: "site", id: domain },
        details: { channel: "browser", credentialId: session.id },
      }),
    );
    return ok(result);
  } catch (error) {
    await audit(
      "sites.deleted",
      "failure",
      auditContext({
        request,
        requestId,
        actor: session?.user,
        target: { type: "site", ...(domain ? { id: domain } : {}) },
        error,
        details: {
          channel: "browser",
          ...(session ? { credentialId: session.id } : {}),
        },
      }),
    );
    return fail(error);
  }
}

export const PATCH = withRequestScope(handlePATCH);
export const DELETE = withRequestScope(handleDELETE);
