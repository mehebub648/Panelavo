import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth/require-user";
import {
  loadPanelavoAccountServers,
  updatePanelavoAccountServerLabel,
} from "@/server/auth/panelavo-account-servers";
import { fail, ok } from "@/server/http";
import { assertWriteRequest } from "@/server/security/request";

async function handleGET(request: NextRequest) {
  try {
    const session = await requireUser({ allowDuringUpdate: true });
    return ok(
      await loadPanelavoAccountServers({
        session,
        localUserId: String(session.user.id),
        accountId: request.nextUrl.searchParams.get("account") ?? undefined,
      }),
    );
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireUser({ allowDuringUpdate: true });
    const input = z
      .object({
        connectionId: z.string().uuid(),
        label: z.string().max(80),
        accountId: z.string().uuid().optional(),
      })
      .strict()
      .parse(await request.json());
    return ok(
      await updatePanelavoAccountServerLabel({
        ...input,
        session,
        localUserId: String(session.user.id),
      }),
    );
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
