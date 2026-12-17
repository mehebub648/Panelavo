import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { passkeyRegistrationSchema, twoFactorSchema } from "@/schemas/auth";
import {
  beginPasskeyRegistration,
  finishPasskeyRegistration,
  listPasskeys,
  removePasskey,
} from "@/server/auth/passkeys";
import { requireUser } from "@/server/auth/require-user";
import {
  getSession,
  revokePasskeySessions,
  updateSession,
} from "@/server/auth/session";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { audit } from "@/server/security/log";
import {
  assertSecureAuthenticationRequest,
  assertWriteRequest,
  rateLimit,
} from "@/server/security/request";

async function handlePOST(request: NextRequest) {
  let username: string | undefined;
  try {
    assertWriteRequest(request);
    assertSecureAuthenticationRequest(request);
    const session = await requireUser({ allowDuringUpdate: true });
    const { user } = session;
    username = user.username;
    const input = passkeyRegistrationSchema.parse(await request.json());
    const host = request.headers.get("host");
    if (input.step === "options") {
      // This checks the password and code, so it gets a sign-in sized budget.
      rateLimit(`profile:passkey-proof:${user.id}`, 10, 15 * 60_000);
      const client = getCloudPanelClient();
      await client.verifyPassword(
        session.record.cloudPanel,
        input.currentPassword,
      );
      if (user.mfa) {
        const { code } = twoFactorSchema.parse({ code: input.code ?? "" });
        await client.verifyTwoFactor({
          session: { ...session.record.cloudPanel, userId: String(user.id) },
          code,
        });
      }
      return ok(
        await beginPasskeyRegistration({ host, sessionId: session.id, user }),
      );
    }
    rateLimit(`profile:passkeys:${user.id}`, 20, 60_000);
    const added = await finishPasskeyRegistration({
      host,
      sessionId: session.id,
      user,
      name: input.name,
      response: input.response,
    });
    // An administrator may have reset or disabled the account meanwhile. That
    // ends its sessions first, so a passkey saved after it is taken back.
    if (!(await getSession())) {
      await removePasskey(added.id, user);
      throw new AppError("SESSION_EXPIRED", "Your session has expired.", 401);
    }
    await audit("profile.passkey.added", "success", {
      actor: user,
      target: { type: "passkey", id: added.id, name: added.name },
    });
    return ok(await listPasskeys(user));
  } catch (error) {
    await audit("profile.passkey.added", "failure", { actor: username, error });
    return fail(error);
  }
}

async function handleDELETE(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireUser({ allowDuringUpdate: true });
    rateLimit(`profile:passkeys:${session.user.id}`, 20, 60_000);
    const { id } = z
      .object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,1400}$/) })
      .strict()
      .parse(await request.json());
    const own = (await listPasskeys(session.user)).some(
      (item) => item.id === id,
    );
    if (!own)
      throw new AppError("INVALID_REQUEST", "Passkey not found.", 404);
    // Removing a passkey ends the sessions it started, except this one.
    if (session.record.passkeyId === id)
      await updateSession(session.id, { passkeyId: undefined });
    const removed = await removePasskey(id, session.user);
    await revokePasskeySessions(id);
    await audit("profile.passkey.removed", "success", {
      actor: session.user,
      target: { type: "passkey", id, name: removed?.name },
    });
    return ok(await listPasskeys(session.user));
  } catch (error) {
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
export const DELETE = withRequestScope(handleDELETE);
