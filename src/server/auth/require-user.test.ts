import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPanelUser } from "@/types/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";

const dependencies = vi.hoisted(() => ({
  getSession: vi.fn(),
  destroySession: vi.fn(),
  updateSession: vi.fn(),
  getCurrentUser: vi.fn(),
  isPanelUpdateRunning: vi.fn(),
}));

vi.mock("react", () => ({ cache: (work: unknown) => work }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("./session", () => ({
  getSession: dependencies.getSession,
  destroySession: dependencies.destroySession,
  updateSession: dependencies.updateSession,
}));
vi.mock("./panel-roles", () => ({
  decorateUser: async (user: unknown) => user,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ getCurrentUser: dependencies.getCurrentUser }),
}));
vi.mock("@/server/updates/panel-updater", () => ({
  isPanelUpdateRunning: dependencies.isPanelUpdateRunning,
}));

import { requireUser } from "./require-user";

const original: CloudPanelUser = {
  id: "account-1",
  username: "alice",
  canCreateSites: false,
  role: "user",
};

describe("browser session identity", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dependencies.getSession.mockResolvedValue({
      id: "session-1",
      record: {
        cloudPanel: {
          usernameHint: "alice",
          cliAuthenticated: true,
          cookies: {},
        },
        user: original,
      },
    });
    dependencies.getCurrentUser.mockResolvedValue(original);
    dependencies.isPanelUpdateRunning.mockResolvedValue(false);
  });

  it("keeps existing sessions with an unchanged user ID and refreshes live permissions", async () => {
    const current = { ...original, role: "site-manager", canCreateSites: true };
    dependencies.getCurrentUser.mockResolvedValue(current);
    expect((await requireUser()).user).toEqual(current);
    expect(dependencies.updateSession).toHaveBeenCalledWith("session-1", {
      user: current,
    });
    expect(dependencies.destroySession).not.toHaveBeenCalled();
  });

  it("rejects a recreated account with the same username before refreshing the session", async () => {
    dependencies.getCurrentUser.mockResolvedValue({
      ...original,
      id: "account-2",
    });
    await expect(requireUser()).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
      status: 401,
    });
    expect(dependencies.destroySession).toHaveBeenCalledOnce();
    expect(dependencies.updateSession).not.toHaveBeenCalled();
  });

  it("rejects an authenticated record without its original account identity", async () => {
    dependencies.getSession.mockResolvedValue({
      id: "session-1",
      record: { cloudPanel: { usernameHint: "alice", cookies: {} } },
    });
    await expect(requireUser()).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
    });
    expect(dependencies.destroySession).toHaveBeenCalledOnce();
    expect(dependencies.updateSession).not.toHaveBeenCalled();
  });

  it("expires the session when the account has been removed", async () => {
    dependencies.getCurrentUser.mockRejectedValue(
      new AppError("SESSION_EXPIRED", "Account removed.", 401),
    );
    await expect(requireUser()).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
    });
    expect(dependencies.destroySession).toHaveBeenCalledOnce();
  });

  it("does not sign a user out for a temporary CloudPanel error", async () => {
    dependencies.getCurrentUser.mockRejectedValue(
      new AppError("CLOUDPANEL_UNAVAILABLE", "Try again.", 503),
    );
    await expect(requireUser()).rejects.toMatchObject({ status: 503 });
    expect(dependencies.destroySession).not.toHaveBeenCalled();
  });
});
