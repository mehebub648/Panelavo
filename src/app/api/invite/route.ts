import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import type { CloudPanelSession } from "@/types/cloudpanel";
import { redeemInviteToken, verifyInviteToken } from "@/server/auth/invites";
import { cloudRoleFor, setPanelAdmin } from "@/server/auth/panel-roles";
import { notifySuperAdminAdded } from "@/server/administration/user-service";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { audit } from "@/server/security/log";
import { assertWriteRequest, rateLimit } from "@/server/security/request";
import { fail, ok } from "@/server/http";
import {
  getSecuritySettings,
  passwordPolicyError,
} from "@/server/settings/store";

// Redeems an invitation link: the invitee chooses a password and the account
// is created with exactly the access the issuing super admin signed into the
// token. The creation runs under the issuer's authority (their username is
// part of the signed payload), so a revoked or demoted issuer voids the link.
async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    rateLimit(`invite:${ip}`, 5, 10 * 60_000);
    const body = (await request.json()) as Record<string, unknown>;
    const token = String(body.token ?? "");
    const payload = await verifyInviteToken(token);
    if (!payload)
      throw new AppError(
        "INVALID_REQUEST",
        "This invitation link is invalid or has expired.",
        400,
      );
    const password = String(body.password ?? "");
    const passwordError = passwordPolicyError(
      password,
      await getSecuritySettings(),
    );
    if (passwordError)
      throw new AppError("INVALID_REQUEST", passwordError, 400);

    const username = await redeemInviteToken(token, async (reserved) => {
      const issuerSession: CloudPanelSession = {
        cookies: {},
        usernameHint: reserved.invitedBy,
        cliAuthenticated: true,
      };
      const client = getCloudPanelClient();
      const issuer = await client
        .getCurrentUser(issuerSession)
        .catch(() => null);
      if (issuer?.panelRole !== "super-admin")
        throw new AppError(
          "INVALID_REQUEST",
          "This invitation is no longer valid.",
          400,
        );

      await client.manageUser(issuerSession, {
        action: "add",
        username: reserved.username,
        email: reserved.email,
        firstName: reserved.firstName,
        lastName: reserved.lastName,
        password,
        role: cloudRoleFor(reserved.role),
        sites: reserved.sites.join(","),
        timezone: reserved.timezone,
      });
      await setPanelAdmin(reserved.username, reserved.role === "admin");
      if (reserved.role === "super-admin")
        notifySuperAdminAdded(
          reserved.username,
          `${reserved.username} accepted an invitation from ${reserved.invitedBy}.`,
        );
      return reserved.username;
    });
    audit("users.invite.redeem", "success", {
      username,
      invitedBy: payload.invitedBy,
    });
    return ok({ username });
  } catch (error) {
    audit("users.invite.redeem", "failure", {});
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
