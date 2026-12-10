import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/cloudpanel/errors";

const dependencies = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getSession: vi.fn(),
  createSession: vi.fn(),
  destroySession: vi.fn(),
  updateSession: vi.fn(),
  revokeOtherUserSessions: vi.fn(),
  revokeAllUserSessions: vi.fn(),
  manageMfa: vi.fn(),
  verifyTwoFactor: vi.fn(),
  verifyPassword: vi.fn(),
  updateProfile: vi.fn(),
  listUsers: vi.fn(),
  manageUser: vi.fn(),
  beginMfaEnrollment: vi.fn(),
  clearMfaEnrollment: vi.fn(),
  getMfaEnrollment: vi.fn(),
  setPanelAdmin: vi.fn(),
  revokeAllMcpConnections: vi.fn(),
  revokeFleetAuthorizationForUser: vi.fn(),
  listInvitations: vi.fn(),
  revokeInvitation: vi.fn(),
  panelActorFromSession: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({
  requireUser: dependencies.requireUser,
}));
vi.mock("@/server/auth/session", () => ({
  getSession: dependencies.getSession,
  createSession: dependencies.createSession,
  destroySession: dependencies.destroySession,
  updateSession: dependencies.updateSession,
  revokeOtherUserSessions: dependencies.revokeOtherUserSessions,
  revokeAllUserSessions: dependencies.revokeAllUserSessions,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    manageMfa: dependencies.manageMfa,
    verifyTwoFactor: dependencies.verifyTwoFactor,
    verifyPassword: dependencies.verifyPassword,
    updateProfile: dependencies.updateProfile,
    listUsers: dependencies.listUsers,
    manageUser: dependencies.manageUser,
  }),
}));
vi.mock("@/server/auth/mfa-enrollment", () => ({
  beginMfaEnrollment: dependencies.beginMfaEnrollment,
  clearMfaEnrollment: dependencies.clearMfaEnrollment,
  getMfaEnrollment: dependencies.getMfaEnrollment,
}));
vi.mock("@/server/auth/panel-roles", () => ({
  cloudRoleFor: (role: string) => (role === "super-admin" ? "admin" : "user"),
  setPanelAdmin: dependencies.setPanelAdmin,
}));
vi.mock("@/server/auth/user-invitation", () => ({
  createUserInvitation: vi.fn(),
}));
vi.mock("@/server/auth/site-access", () => ({
  panelActorFromSession: dependencies.panelActorFromSession,
}));
vi.mock("@/server/mcp/public-url", () => ({ getMcpPublicUrls: vi.fn() }));
vi.mock("@/server/security/request", () => ({
  assertWriteRequest: vi.fn(),
  assertSecureAuthenticationRequest: vi.fn(),
  clientKey: vi.fn(),
  rateLimit: vi.fn(),
}));
vi.mock("@/server/security/log", () => ({
  audit: dependencies.audit,
  auditContext: (value: unknown) => value,
}));
vi.mock("@/server/mcp/oauth", () => ({
  revokeAllMcpConnections: dependencies.revokeAllMcpConnections,
}));
vi.mock("@/server/fleet/service", () => ({
  revokeFleetAuthorizationForUser: dependencies.revokeFleetAuthorizationForUser,
}));
vi.mock("@/server/auth/invites", () => ({
  listInvitations: dependencies.listInvitations,
  revokeInvitation: dependencies.revokeInvitation,
}));
vi.mock("@/server/settings/store", () => ({
  getSecuritySettings: vi.fn().mockResolvedValue({}),
  passwordPolicyError: vi.fn(),
}));
vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("test-qr") },
}));

import { POST as manageMfa } from "@/app/api/profile/mfa/route";
import { POST as manageUser } from "@/app/api/users/route";
import { POST as updateProfile } from "@/app/api/profile/route";
import { POST as verifyTwoFactor } from "@/app/api/auth/two-factor/route";

const user = {
  id: "account-1",
  username: "alice",
  canCreateSites: true,
  panelRole: "super-admin",
};
const target = { ...user, id: "account-2", username: "bob", panelRole: "user" };
const session = {
  id: "current-session",
  user,
  record: {
    cloudPanel: { cookies: {}, usernameHint: "alice", cliAuthenticated: true },
  },
};

function request(body: Record<string, unknown>) {
  return new NextRequest("https://panel.example.test/api/profile", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  dependencies.requireUser.mockResolvedValue(session);
  dependencies.panelActorFromSession.mockReturnValue({
    user,
    cloudPanel: session.record.cloudPanel,
    authentication: "browser",
    credentialId: session.id,
  });
  dependencies.getSession.mockResolvedValue({
    ...session,
    record: { ...session.record, twoFactorPending: true },
  });
  dependencies.verifyTwoFactor.mockResolvedValue({
    status: "authenticated",
    session: session.record.cloudPanel,
    user,
  });
  dependencies.manageMfa.mockResolvedValue(user);
  dependencies.updateProfile.mockResolvedValue(user);
  dependencies.listUsers.mockResolvedValue([target]);
  dependencies.getMfaEnrollment.mockResolvedValue("test-enrollment");
});

describe("MFA challenge completion", () => {
  it("replaces a valid pending challenge with a fresh authenticated session", async () => {
    expect((await verifyTwoFactor(request({ code: "123456" }))).status).toBe(
      200,
    );
    expect(dependencies.destroySession).toHaveBeenCalledOnce();
    expect(dependencies.createSession).toHaveBeenCalledWith({
      cloudPanel: session.record.cloudPanel,
      user,
    });
    expect(dependencies.updateSession).not.toHaveBeenCalled();
  });

  it("removes a challenge whose original account no longer matches", async () => {
    dependencies.verifyTwoFactor.mockRejectedValue(
      new AppError("SESSION_EXPIRED", "Sign in again.", 401),
    );
    expect((await verifyTwoFactor(request({ code: "123456" }))).status).toBe(
      401,
    );
    expect(dependencies.destroySession).toHaveBeenCalledOnce();
    expect(dependencies.updateSession).not.toHaveBeenCalled();
  });

  it("allows retry after a wrong code without signing the user out", async () => {
    dependencies.verifyTwoFactor.mockRejectedValue(
      new AppError("INVALID_TWO_FACTOR_CODE", "Wrong code.", 401),
    );
    expect((await verifyTwoFactor(request({ code: "000000" }))).status).toBe(
      401,
    );
    expect(dependencies.destroySession).not.toHaveBeenCalled();
    expect(dependencies.updateSession).not.toHaveBeenCalled();
  });

  it("does not end an authenticated session when another tab submits an old challenge", async () => {
    dependencies.getSession.mockResolvedValue(session);
    expect((await verifyTwoFactor(request({ code: "123456" }))).status).toBe(
      401,
    );
    expect(dependencies.destroySession).not.toHaveBeenCalled();
    expect(dependencies.verifyTwoFactor).not.toHaveBeenCalled();
  });
});

describe("MFA session revocation", () => {
  it.each(["enable", "disable"])(
    "revokes other browser sessions after successful MFA %s",
    async (action) => {
      const response = await manageMfa(request({ action, code: "123456" }));
      expect(response.status).toBe(200);
      expect(dependencies.revokeOtherUserSessions).toHaveBeenCalledWith(
        "alice",
        "current-session",
      );
      expect(dependencies.revokeAllUserSessions).not.toHaveBeenCalled();
      expect(dependencies.revokeAllMcpConnections).toHaveBeenCalledWith(
        "account-1",
        "alice",
      );
      expect(dependencies.revokeFleetAuthorizationForUser).toHaveBeenCalledWith(
        user,
      );
    },
  );

  it("does not revoke sessions when MFA verification fails", async () => {
    dependencies.manageMfa.mockRejectedValue(
      new AppError("INVALID_TWO_FACTOR_CODE", "Invalid code.", 401),
    );
    const response = await manageMfa(
      request({ action: "disable", code: "000000" }),
    );
    expect(response.status).toBe(401);
    expect(dependencies.revokeOtherUserSessions).not.toHaveBeenCalled();
    expect(dependencies.revokeAllMcpConnections).not.toHaveBeenCalled();
    expect(dependencies.revokeFleetAuthorizationForUser).not.toHaveBeenCalled();
  });

  it("does not revoke sessions just for starting enrollment", async () => {
    expect(
      (
        await manageMfa(
          request({ action: "start", currentPassword: "test-password" }),
        )
      ).status,
    ).toBe(200);
    expect(dependencies.verifyPassword).toHaveBeenCalled();
    expect(dependencies.revokeOtherUserSessions).not.toHaveBeenCalled();
  });
});

describe("administrator session revocation", () => {
  it.each([
    { action: "reset-password" },
    { action: "delete" },
    { action: "update", role: "user", status: false },
  ])(
    "revokes all target sessions after $action (status $status)",
    async (body) => {
      const response = await manageUser(request({ ...body, username: "BOB" }));
      expect(response.status).toBe(200);
      expect(dependencies.revokeAllUserSessions).toHaveBeenCalledWith("bob");
      expect(dependencies.revokeAllMcpConnections).toHaveBeenCalledWith(
        "account-2",
        "bob",
      );
      expect(dependencies.revokeFleetAuthorizationForUser).toHaveBeenCalledWith(
        target,
      );
    },
  );

  it("keeps browser sessions on an ordinary role or assignment update", async () => {
    expect(
      (
        await manageUser(
          request({
            action: "update",
            username: "bob",
            role: "user",
            status: true,
          }),
        )
      ).status,
    ).toBe(200);
    expect(dependencies.revokeAllUserSessions).not.toHaveBeenCalled();
    expect(dependencies.revokeFleetAuthorizationForUser).toHaveBeenCalledWith(
      target,
    );
  });

  it("does not revoke credentials when the account mutation fails", async () => {
    dependencies.manageUser.mockRejectedValue(
      new AppError("INVALID_REQUEST", "Cannot change account.", 400),
    );
    expect(
      (await manageUser(request({ action: "reset-password", username: "bob" })))
        .status,
    ).toBe(400);
    expect(dependencies.revokeAllUserSessions).not.toHaveBeenCalled();
    expect(dependencies.revokeAllMcpConnections).not.toHaveBeenCalled();
    expect(dependencies.revokeFleetAuthorizationForUser).not.toHaveBeenCalled();
    expect(dependencies.audit).toHaveBeenCalledWith(
      "users.mutated",
      "failure",
      expect.objectContaining({
        actor: user,
        target: { type: "user", id: "bob" },
        details: expect.objectContaining({
          channel: "browser",
          credentialId: "current-session",
          operation: "reset-password",
        }),
      }),
    );
  });

  it("audits a successful account mutation without password contents", async () => {
    expect(
      (
        await manageUser(
          request({
            action: "reset-password",
            username: "bob",
            password: "must-not-be-audited",
          }),
        )
      ).status,
    ).toBe(200);
    expect(dependencies.audit).toHaveBeenCalledWith(
      "users.mutated",
      "success",
      expect.objectContaining({
        actor: user,
        target: { type: "user", id: "bob" },
        details: {
          channel: "browser",
          credentialId: "current-session",
          operation: "reset-password",
        },
      }),
    );
    expect(JSON.stringify(dependencies.audit.mock.calls)).not.toContain(
      "must-not-be-audited",
    );
  });

  it("refuses a non-administrator before any account change or revocation", async () => {
    dependencies.requireUser.mockResolvedValue({
      ...session,
      user: { ...user, panelRole: "user" },
    });
    expect(
      (await manageUser(request({ action: "delete", username: "alice" })))
        .status,
    ).toBe(403);
    expect(dependencies.manageUser).not.toHaveBeenCalled();
    expect(dependencies.revokeAllUserSessions).not.toHaveBeenCalled();
  });
});

describe("administrator invitation revocation", () => {
  it("revokes one pending invitation and records its identifier", async () => {
    dependencies.listInvitations.mockResolvedValue([]);
    const invitationId = "11111111-1111-4111-8111-111111111111";

    const response = await manageUser(
      request({
        action: "revoke-invitation",
        invitationId,
        username: "invited-user",
      }),
    );

    expect(response.status).toBe(200);
    expect(dependencies.revokeInvitation).toHaveBeenCalledWith(invitationId);
    expect(dependencies.manageUser).not.toHaveBeenCalled();
    expect(dependencies.audit).toHaveBeenCalledWith(
      "users.mutated",
      "success",
      expect.objectContaining({
        target: { type: "invitation", id: invitationId },
        details: expect.objectContaining({
          operation: "revoke-invitation",
        }),
      }),
    );
  });
});

it("preserves the existing self-service password-change revocation behavior", async () => {
  const response = await updateProfile(
    request({
      action: "change-password",
      currentPassword: "old-password",
      newPassword: "new-test-password",
    }),
  );
  expect(response.status).toBe(200);
  expect(dependencies.revokeOtherUserSessions).toHaveBeenCalledWith(
    "alice",
    "current-session",
  );
  expect(dependencies.revokeAllMcpConnections).toHaveBeenCalledWith(
    "account-1",
    "alice",
  );
  expect(dependencies.revokeFleetAuthorizationForUser).toHaveBeenCalledWith(
    user,
  );
});
