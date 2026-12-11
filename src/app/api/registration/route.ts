import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { audit } from "@/server/security/log";
import { assertWriteRequest } from "@/server/security/request";
import {
  disconnectRegistration,
  enableRegistration,
  getRegistration,
} from "@/server/registration/client";

const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("enable"),
    code: z.string().trim().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/),
    // Accepted temporarily so an already-open pre-upgrade settings page can
    // submit once; the value is intentionally ignored.
    label: z.string().max(80).optional(),
  }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
  z.object({ action: z.literal("erase") }).strict(),
  z.object({ action: z.literal("retry-cleanup") }).strict(),
]);

async function requireSuperAdmin() {
  const session = await requireUser();
  if (session.user.panelRole !== "super-admin")
    throw new AppError(
      "FORBIDDEN",
      "Installation registration is available to super administrators only.",
      403,
    );
  return session;
}

async function handleGET() {
  try {
    await requireSuperAdmin();
    return ok(await getRegistration());
  } catch (error) {
    return fail(error);
  }
}

async function handlePUT(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireSuperAdmin();
    const input = actionSchema.parse(await request.json());
    const previous = input.action === "retry-cleanup" ? await getRegistration() : undefined;
    const erase = input.action === "erase" || previous?.pendingCleanup === "erase";
    const result = input.action === "enable"
      ? await enableRegistration({ code: input.code })
      : await disconnectRegistration(erase);
    const pendingCleanup = result.pendingCleanup;
    await audit(
      input.action === "enable"
        ? "registration.enabled"
        : pendingCleanup
          ? `registration.${pendingCleanup}_pending`
        : erase
          ? "registration.erased"
          : "registration.disconnected",
      pendingCleanup ? "failure" : "success",
      { actor: session.user },
    );
    return ok(result);
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const PUT = withRequestScope(handlePUT);
