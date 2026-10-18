import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPanelUser } from "@/types/cloudpanel";
import { LiveCloudPanelClient } from "./live-client";

const user: CloudPanelUser = {
  id: "account-1",
  username: "alice",
  canCreateSites: false,
  mfa: true,
};
const client = new LiveCloudPanelClient();
const pendingSession = {
  cookies: {},
  usernameHint: "alice",
  userId: "account-1",
  cliAuthenticated: true,
  pendingTwoFactor: true,
};
const bridge = vi.spyOn(
  client as unknown as {
    bridge: (input: unknown) => Promise<{ ok: boolean; user?: CloudPanelUser }>;
  },
  "bridge",
);

describe("CloudPanel authentication identity", () => {
  beforeEach(() => {
    bridge.mockReset();
    bridge.mockResolvedValue({ ok: true, user });
  });

  it.each([false, true])(
    "binds password authentication to the account ID (MFA %s)",
    async (mfa) => {
      bridge.mockResolvedValue({ ok: true, user: { ...user, mfa } });
      const result = await client.login({
        username: "alice",
        password: "test-password",
      });
      expect(result.status).toBe(mfa ? "two-factor-required" : "authenticated");
      expect(result.session).toMatchObject({
        usernameHint: "alice",
        userId: "account-1",
      });
    },
  );

  it("completes MFA only for the original account", async () => {
    const result = await client.verifyTwoFactor({
      session: pendingSession,
      code: "123456",
    });
    expect(result.status).toBe("authenticated");
    expect(result.session).toMatchObject({
      userId: "account-1",
      pendingTwoFactor: false,
    });
  });

  it("rejects a recreated account during MFA verification", async () => {
    bridge.mockResolvedValue({ ok: true, user: { ...user, id: "account-2" } });
    await expect(
      client.verifyTwoFactor({
        session: pendingSession,
        code: "123456",
      }),
    ).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 401 });
  });

  it("requires a new sign-in for an old unbound pending challenge", async () => {
    await expect(
      client.verifyTwoFactor({
        session: { ...pendingSession, userId: undefined },
        code: "123456",
      }),
    ).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 401 });
    expect(bridge).not.toHaveBeenCalled();
  });

  it("keeps invalid MFA codes distinguishable from an expired challenge", async () => {
    bridge.mockResolvedValue({ ok: false });
    await expect(
      client.verifyTwoFactor({
        session: pendingSession,
        code: "000000",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TWO_FACTOR_CODE" });
  });
});
