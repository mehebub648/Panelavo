import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import {
  getIncomingMove,
  manageIncomingMove,
  removeIncomingMove,
} from "@/server/moves/service";
import { withRequestScope } from "@/server/request-scope";
import { assertWriteRequest } from "@/server/security/request";

type Context = { params: Promise<{ id: string }> };

async function handleGET(_request: NextRequest, { params }: Context) {
  try {
    const actor = panelActorFromSession(await requireUser());
    return ok(await getIncomingMove(actor, (await params).id));
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(request: NextRequest, { params }: Context) {
  try {
    assertWriteRequest(request);
    const actor = panelActorFromSession(await requireUser());
    return ok(
      await manageIncomingMove(actor, (await params).id, await request.json()),
    );
  } catch (error) {
    return fail(error);
  }
}

async function handleDELETE(request: NextRequest, { params }: Context) {
  try {
    assertWriteRequest(request);
    const actor = panelActorFromSession(await requireUser());
    return ok(await removeIncomingMove(actor, (await params).id));
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
export const DELETE = withRequestScope(handleDELETE);
