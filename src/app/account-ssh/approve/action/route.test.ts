import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  decide: vi.fn(),
  verifyPassword: vi.fn(),
  verifyTwoFactor: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/server/auth/site-access", () => ({ panelActorFromSession: (session: unknown) => session }));
vi.mock("@/server/account-ssh", () => ({ decideAccountSshAuthorization: mocks.decide }));
vi.mock("@/server/sites/panel-self", () => ({ getPanelPublicDomain: () => "panel.example" }));
vi.mock("@/server/cloudpanel", () => ({ getCloudPanelClient: () => ({ verifyPassword: mocks.verifyPassword, verifyTwoFactor: mocks.verifyTwoFactor }) }));

import { POST } from "./route";

const user = { id: "local-user", username: "alice", panelRole: "super-admin", mfa: true };
const localSession = { id: "session", user, record: { cloudPanel: { cookies: {}, usernameHint: "alice", userId: "local-user" } } };

function request(values: Record<string, string>) {
  return new Request("https://panel.example/account-ssh/approve/action", {
    method: "POST",
    headers: { origin: "https://panel.example", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id: "36f58c46-d784-4eb6-a708-967242026307", token: "token", decision: "approve", ...values }),
  });
}

describe("Account SSH local reauthentication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue(localSession);
    mocks.verifyTwoFactor.mockResolvedValue({ status: "authenticated", user });
  });

  it("rejects approval from an SSO-created browser session", async () => {
    mocks.requireUser.mockResolvedValue({ ...localSession, record: { ...localSession.record, panelavoSsoLinkId: "link" } });
    const response = await POST(request({ currentPassword: "password", twoFactorCode: "123456" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://panel.example/account-ssh/approve?expired=1");
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it("requires current local password and MFA before approval", async () => {
    const response = await POST(request({ currentPassword: "password", twoFactorCode: "123456" }));
    expect(response.status).toBe(303);
    expect(mocks.verifyPassword).toHaveBeenCalledWith(localSession.record.cloudPanel, "password");
    expect(mocks.verifyTwoFactor).toHaveBeenCalledWith({ session: localSession.record.cloudPanel, code: "123456" });
    expect(mocks.decide).toHaveBeenCalledOnce();
  });

  it("allows denial without disclosing a local password or MFA code", async () => {
    const response = await POST(request({ decision: "deny" }));
    expect(response.status).toBe(303);
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.decide).toHaveBeenCalledOnce();
  });
});
