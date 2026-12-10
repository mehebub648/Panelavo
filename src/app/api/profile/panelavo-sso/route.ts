import { withRequestScope } from "@/server/request-scope";
import { z } from "zod";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import {
  listPanelavoSsoLinks,
  removePanelavoSsoLink,
} from "@/server/auth/panelavo-sso-store";
import { revokePanelavoSsoSessions } from "@/server/auth/session";
import { discardCloudInterfaceSsoReadyForLink } from "@/server/cloud-interface/context";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { assertWriteRequest } from "@/server/security/request";

async function handleDELETE(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireUser({ allowDuringUpdate: true });
    const { id } = z.object({ id: z.string().uuid() }).parse(await request.json());
    const removed = await removePanelavoSsoLink(id, String(session.user.id));
    if (!removed)
      throw new AppError("INVALID_REQUEST", "Panelavo link not found.", 404);
    await Promise.all([
      revokePanelavoSsoSessions(removed.id),
      discardCloudInterfaceSsoReadyForLink(removed.id),
    ]);
    return ok(await listPanelavoSsoLinks(String(session.user.id)));
  } catch (error) {
    return fail(error);
  }
}

export const DELETE = withRequestScope(handleDELETE);
