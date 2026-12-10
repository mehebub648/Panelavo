import { withRequestScope } from "@/server/request-scope";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { createUserInvitation } from "@/server/auth/user-invitation";
import { panelActorFromSession } from "@/server/auth/site-access";
import { getMcpPublicUrls } from "@/server/mcp/public-url";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { assertWriteRequest, rateLimit } from "@/server/security/request";
import { fail, ok } from "@/server/http";
import { managePanelUser } from "@/server/administration/user-service";
import { audit, auditContext } from "@/server/security/log";
import { listInvitations, revokeInvitation } from "@/server/auth/invites";

async function handleGET() {
  try {
    const session = await requireUser();
    if (session.user.panelRole !== "super-admin")
      throw new AppError(
        "FORBIDDEN",
        "Users are available to administrators only.",
        403,
      );
    return ok({
      users: await getCloudPanelClient().listUsers(session.record.cloudPanel),
      invitations: await listInvitations(),
    });
  } catch (error) {
    return fail(error);
  }
}

async function handlePOST(request: NextRequest) {
  const requestId = randomUUID();
  let session: Awaited<ReturnType<typeof requireUser>> | undefined;
  let action = "unknown";
  let username = "";
  try {
    assertWriteRequest(request);
    session = await requireUser();
    if (session.user.panelRole !== "super-admin")
      throw new AppError(
        "FORBIDDEN",
        "Users are available to administrators only.",
        403,
      );
    rateLimit(`users:${session.user.id}`, 10, 60_000);
    const body = (await request.json()) as Record<string, unknown>;
    action = String(body.action ?? "");
    username = String(body.username ?? "").toLowerCase();

    // Passwordless onboarding: sign the account definition and persist only a
    // hashed link secret plus revocation/consumption state until redemption.
    if (action === "invite") {
      const invitation = await createUserInvitation(
        panelActorFromSession(session),
        body,
        getMcpPublicUrls(request).origin,
      );
      await audit(
        "users.mutated",
        "success",
        auditContext({
          request,
          requestId,
          actor: session.user,
          target: { type: "user", ...(username ? { id: username } : {}) },
          details: {
            channel: "browser",
            credentialId: session.id,
            operation: action,
          },
        }),
      );
      return ok(invitation);
    }

    if (action === "revoke-invitation") {
      const invitationId = String(body.invitationId ?? "");
      if (!/^[0-9a-f-]{36}$/.test(invitationId))
        throw new AppError(
          "INVALID_REQUEST",
          "Choose a valid invitation.",
          400,
        );
      await revokeInvitation(invitationId);
      username = String(body.username ?? "").toLowerCase();
      await audit(
        "users.mutated",
        "success",
        auditContext({
          request,
          requestId,
          actor: session.user,
          target: { type: "invitation", id: invitationId },
          details: {
            channel: "browser",
            credentialId: session.id,
            operation: action,
          },
        }),
      );
      return ok({ invitations: await listInvitations() });
    }

    // The UI speaks panel roles; CloudPanel only stores its three native
    // roles. Translate before the CLI/bridge call and keep the local overlay
    // (which marks panel admins) in sync with the outcome.
    await managePanelUser(panelActorFromSession(session), body);
    await audit(
      "users.mutated",
      "success",
      auditContext({
        request,
        requestId,
        actor: session.user,
        target: { type: "user", ...(username ? { id: username } : {}) },
        details: {
          channel: "browser",
          credentialId: session.id,
          operation: action,
        },
      }),
    );
    return ok({});
  } catch (error) {
    await audit(
      "users.mutated",
      "failure",
      auditContext({
        request,
        requestId,
        actor: session?.user,
        target: { type: "user", ...(username ? { id: username } : {}) },
        error,
        details: {
          channel: "browser",
          ...(session ? { credentialId: session.id } : {}),
          operation: action,
        },
      }),
    );
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
