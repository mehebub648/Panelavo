import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import {
  getOutgoingMove,
  removeOutgoingMove,
  sendMoveOffer,
} from "@/server/moves/service";
import { withRequestScope } from "@/server/request-scope";
import { assertWriteRequest } from "@/server/security/request";

type Context = { params: Promise<{ domain: string }> };

const sendSchema = z
  .object({ code: z.string().min(1).max(1000).optional() })
  .strict();

async function input({ params }: Context) {
  return {
    actor: panelActorFromSession(await requireUser()),
    domain: decodeURIComponent((await params).domain),
  };
}

async function handleGET(_request: NextRequest, context: Context) {
  try {
    const { actor, domain } = await input(context);
    return ok(await getOutgoingMove(actor, domain));
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(request: NextRequest, context: Context) {
  try {
    assertWriteRequest(request);
    const { actor, domain } = await input(context);
    const { code } = sendSchema.parse(await request.json());
    return ok(await sendMoveOffer(actor, domain, code));
  } catch (error) {
    return fail(error);
  }
}

async function handleDELETE(request: NextRequest, context: Context) {
  try {
    assertWriteRequest(request);
    const { actor, domain } = await input(context);
    return ok(await removeOutgoingMove(actor, domain));
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
export const DELETE = withRequestScope(handleDELETE);
