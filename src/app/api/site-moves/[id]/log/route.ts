import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import { readMoveLog } from "@/server/moves/service";
import { withRequestScope } from "@/server/request-scope";

async function handleGET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const actor = panelActorFromSession(await requireUser());
    return ok(await readMoveLog(actor, (await params).id));
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
