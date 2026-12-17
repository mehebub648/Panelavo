import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { loadPanelavoAccountServers } from "@/server/auth/panelavo-account-servers";
import { fail, ok } from "@/server/http";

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

export const GET = withRequestScope(handleGET);
