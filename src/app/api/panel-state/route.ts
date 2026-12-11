import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { exportPanelState } from "../../../../scripts/panel-state.mjs";
import { requireUser } from "@/server/auth/require-user";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { fail } from "@/server/http";
import { audit, auditContext } from "@/server/security/log";
import { assertWriteRequest, rateLimit } from "@/server/security/request";

async function handlePOST(request: NextRequest) {
  let actor;
  try {
    assertWriteRequest(request);
    const session = await requireUser();
    actor = session.user;
    if (actor.panelRole !== "super-admin")
      throw new AppError(
        "FORBIDDEN",
        "Only super administrators can export panel recovery data.",
        403,
      );
    rateLimit(`panel-state:${actor.id}`, 3, 10 * 60_000);
    const input = z
      .object({
        currentPassword: z.string().min(1).max(512),
        passphrase: z.string().min(16).max(512),
      })
      .strict()
      .parse(await request.json());
    await getCloudPanelClient().verifyPassword(
      session.record.cloudPanel,
      input.currentPassword,
    );
    const bundle = await exportPanelState(
      process.cwd(),
      input.passphrase,
      process.env.PANEL_DATA_DIR,
    );
    await audit(
      "panel.recovery.export",
      "success",
      auditContext({ request, actor }),
    );
    return new Response(new Uint8Array(bundle), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="panelavo-recovery.enc"',
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    await audit(
      "panel.recovery.export",
      "failure",
      auditContext({ request, actor }),
    );
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
