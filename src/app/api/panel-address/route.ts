import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { changePanelAddress } from "@/server/settings/panel-address";
import { panelActorFromSession } from "@/server/auth/site-access";
import { getPanelAddressState } from "@/server/settings/panel-address-store";
import { getMcpPublicUrls } from "@/server/mcp/public-url";
import { fail, ok } from "@/server/http";
import { assertWriteRequest, rateLimit } from "@/server/security/request";
import { parsePublicOrigin } from "@/server/network/public-origin";

export const maxDuration = 300;

async function requireSuperAdmin() {
  const session = await requireUser();
  if (session.user.panelRole !== "super-admin")
    throw new AppError(
      "FORBIDDEN",
      "Only Super Admins can change the panel address.",
      403,
    );
  return session;
}
async function handleGET(request: NextRequest) {
  try {
    await requireSuperAdmin();
    const state = getPanelAddressState();
    return ok({
      origin: getMcpPublicUrls(request).origin,
      pendingOrigin: state.pending?.origin,
    });
  } catch (error) {
    return fail(error);
  }
}
async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireSuperAdmin();
    rateLimit(`panel-address:${session.user.id}`, 10, 60_000);
    const input = z
      .object({
        origin: z.string().max(300).transform(parsePublicOrigin),
        confirmation: z.string().max(253),
      })
      .strict()
      .refine(
        (value) => value.confirmation === new URL(value.origin).hostname,
        "Type the new hostname exactly to confirm.",
      )
      .parse(await request.json());
    return ok(
      await changePanelAddress(
        input.origin,
        getMcpPublicUrls(request).origin,
        panelActorFromSession(session),
      ),
    );
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
