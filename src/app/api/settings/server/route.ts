import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { audit } from "@/server/security/log";
import { assertWriteRequest } from "@/server/security/request";
import { getServerProfile, setServerProfile } from "@/server/settings/store";
import { isExpiryDate } from "@/lib/server-expiry";

const schema = z.object({
  nickname: z
    .string()
    .trim()
    .max(60, "Use at most 60 characters.")
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
      message: "Use a single-line nickname.",
    }),
  location: z
    .string()
    .trim()
    .max(120, "Use at most 120 characters.")
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
      message: "Use a single-line location.",
    })
    .default(""),
  expiresOn: z.string().refine((value) => value === "" || isExpiryDate(value), {
    message: "Use a valid expiry date.",
  }),
});

async function requireSuperAdmin() {
  const session = await requireUser();
  if (session.user.panelRole !== "super-admin")
    throw new AppError(
      "FORBIDDEN",
      "Server settings are available to super administrators only.",
      403,
    );
  return session;
}

async function handleGET() {
  try {
    await requireSuperAdmin();
    return ok(await getServerProfile());
  } catch (error) {
    return fail(error);
  }
}

async function handlePUT(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireSuperAdmin();
    const value = await setServerProfile(schema.parse(await request.json()));
    await audit("settings.server.updated", "success", { actor: session.user });
    return ok(value);
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const PUT = withRequestScope(handlePUT);
