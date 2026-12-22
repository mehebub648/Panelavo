import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import { createMoveCode, listIncomingMoves } from "@/server/moves/service";
import { withRequestScope } from "@/server/request-scope";
import { assertWriteRequest } from "@/server/security/request";

async function handleGET() {
  try {
    return ok(
      await listIncomingMoves(panelActorFromSession(await requireUser())),
    );
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    return ok(await createMoveCode(panelActorFromSession(await requireUser())));
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
