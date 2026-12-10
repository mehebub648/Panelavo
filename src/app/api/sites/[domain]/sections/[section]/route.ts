import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { assertWriteRequest } from "@/server/security/request";
import { fail, ok } from "@/server/http";
import { requireUser } from "@/server/auth/require-user";
import {
  panelActorFromSession,
  writableSiteForActor,
} from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import { audit, auditContext } from "@/server/security/log";
import {
  getSiteSectionForActor,
  manageSiteSectionForActor,
} from "@/server/sites/site-section-service";

const readableSections = new Set(["git", "users", "logs", "cron-jobs"]);

async function handleGET(
  _request: NextRequest,
  { params }: { params: Promise<{ domain: string; section: string }> },
) {
  try {
    const session = await requireUser();
    const { domain, section } = await params;
    if (!readableSections.has(section))
      throw new AppError(
        "INVALID_REQUEST",
        "That website section is not available from this endpoint.",
        404,
      );
    const actor = panelActorFromSession(session);
    const decodedDomain = decodeURIComponent(domain);
    if (section !== "git") await writableSiteForActor(actor, decodedDomain);
    return ok(await getSiteSectionForActor(actor, decodedDomain, section));
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(
  request: NextRequest,
  { params }: { params: Promise<{ domain: string; section: string }> },
) {
  const requestId = randomUUID();
  let session: Awaited<ReturnType<typeof requireUser>> | undefined;
  let decodedDomain: string | undefined;
  let section: string | undefined;
  try {
    assertWriteRequest(request);
    const route = await params;
    section = route.section;
    decodedDomain = decodeURIComponent(route.domain);
    session = await requireUser();
    const data = await manageSiteSectionForActor(
      panelActorFromSession(session),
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
        actor: session.user,
        target: { type: "site", id: decodedDomain },
        details: {
          channel: "browser",
          credentialId: session.id,
          section,
        },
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
        actor: session?.user,
        target: {
          type: "site",
          ...(decodedDomain ? { id: decodedDomain } : {}),
        },
        error,
        details: {
          channel: "browser",
          ...(session ? { credentialId: session.id } : {}),
          ...(section ? { section } : {}),
        },
      }),
    );
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
