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

// Actions that only read: a log read, and when each cron job last started.
function isQuietRead(section: string, submitted: unknown) {
  if (typeof submitted !== "object" || submitted === null) return false;
  const action = (submitted as { action?: unknown }).action;
  return (
    (section === "logs" && action === "read") ||
    (section === "cron-jobs" && action === "history")
  );
}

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
    const submitted: unknown = await request.json();
    const data = await manageSiteSectionForActor(
      panelActorFromSession(session),
      decodedDomain,
      section,
      submitted,
    );
    // Reads change nothing, and the log viewer polls while it follows a
    // log, so only failed reads reach the audit log.
    if (isQuietRead(section, submitted)) return ok(data);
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
