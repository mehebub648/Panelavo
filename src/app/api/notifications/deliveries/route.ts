import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { assertWriteRequest } from "@/server/security/request";
import { listDeliveries } from "@/server/notifications/history";
import { retryNotification } from "@/server/notifications/send";

const retrySchema = z.object({ id: z.string().uuid() }).strict();

async function requireSuperAdmin() {
  const session = await requireUser();
  if (session.user.panelRole !== "super-admin")
    throw new AppError(
      "FORBIDDEN",
      "Notification history is available to super administrators only.",
      403,
    );
}

async function handleGET() {
  try {
    await requireSuperAdmin();
    return ok({ deliveries: await listDeliveries() });
  } catch (error) {
    return fail(error);
  }
}

/** Sends the failed channels of one recorded notification again now. */
async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    await requireSuperAdmin();
    const { id } = retrySchema.parse(await request.json());
    const delivery = await retryNotification(id, true);
    if (!delivery)
      throw new AppError(
        "INVALID_REQUEST",
        "That notification has nothing left to retry.",
        409,
      );
    return ok(delivery);
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
