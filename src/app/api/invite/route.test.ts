import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { passwordPolicyError as realPasswordPolicyError } from "@/server/settings/store";

const dependencies = vi.hoisted(() => ({
  verifyInviteToken: vi.fn(),
  redeemInviteToken: vi.fn(),
  getCurrentUser: vi.fn(),
  manageUser: vi.fn(),
  setPanelAdmin: vi.fn(),
  getSecuritySettings: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/server/auth/invites", () => ({
  verifyInviteToken: dependencies.verifyInviteToken,
  redeemInviteToken: dependencies.redeemInviteToken,
}));
vi.mock("@/server/auth/panel-roles", () => ({
  cloudRoleFor: (role: string) => role,
  setPanelAdmin: dependencies.setPanelAdmin,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    getCurrentUser: dependencies.getCurrentUser,
    manageUser: dependencies.manageUser,
  }),
}));
vi.mock("@/server/settings/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/settings/store")>();
  return {
    ...actual,
    getSecuritySettings: dependencies.getSecuritySettings,
  };
});
vi.mock("@/server/security/log", () => ({ audit: dependencies.audit }));
vi.mock("@/server/security/request", () => ({
  assertWriteRequest: vi.fn(),
  rateLimit: vi.fn(),
  clientKey: vi.fn(() => "203.0.113.8"),
}));

import { POST } from "./route";

const invitation = {
  username: "new-user",
  email: "new@example.test",
  firstName: "New",
  lastName: "User",
  role: "user",
  sites: ["example.test"],
  timezone: "UTC",
  invitedBy: "admin",
};

function request(password: string) {
  return new NextRequest("https://panel.example.test/api/invite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "invite-secret", password }),
  });
}

describe("invitation password policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.verifyInviteToken.mockReturnValue(invitation);
    dependencies.redeemInviteToken.mockImplementation(
      async (
        _token: string,
        work: (value: typeof invitation) => Promise<unknown>,
      ) => work(invitation),
    );
    dependencies.getCurrentUser.mockResolvedValue({ panelRole: "super-admin" });
    dependencies.getSecuritySettings.mockResolvedValue({
      sessionLifetimeMinutes: 60,
      passwordMinLength: 16,
      requireUppercase: true,
      requireLowercase: true,
      requireNumber: true,
      requireSymbol: true,
    });
  });

  it("rejects a password that meets the old length check but not configured composition", async () => {
    const response = await POST(request("sixteenlettersonly"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "INVALID_REQUEST", message: "Add an uppercase letter." },
    });
    expect(dependencies.manageUser).not.toHaveBeenCalled();
  });

  it("accepts a password that satisfies the canonical configured policy", async () => {
    const password = "CompliantPass123!";
    expect(
      realPasswordPolicyError(
        password,
        await dependencies.getSecuritySettings(),
      ),
    ).toBeNull();

    const response = await POST(request(password));

    expect(response.status).toBe(200);
    expect(dependencies.manageUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ username: "new-user", password }),
    );
  });
});
