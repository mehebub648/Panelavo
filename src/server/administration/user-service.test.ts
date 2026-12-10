import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({
  users: [] as { id: string; username: string; role?: string }[],
  manageUser: vi.fn(async () => undefined),
  notify: vi.fn(async () => ({ configured: true })),
}));

vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    listUsers: async () => mocks.users,
    manageUser: mocks.manageUser,
  }),
}));
vi.mock("@/server/auth/session", () => ({
  revokeAllUserSessions: vi.fn(async () => undefined),
}));
vi.mock("@/server/auth/panel-roles", () => ({
  cloudRoleFor: (role: string) =>
    role === "super-admin"
      ? "admin"
      : role === "manager"
        ? "site-manager"
        : "user",
  setPanelAdmin: vi.fn(async () => undefined),
}));
vi.mock("@/server/fleet/service", () => ({
  revokeFleetAuthorizationForUser: vi.fn(async () => undefined),
}));
vi.mock("@/server/mcp/oauth", () => ({
  revokeAllMcpConnections: vi.fn(async () => undefined),
}));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: mocks.notify,
}));

import { managePanelUser } from "./user-service";

const actor = {
  authentication: "session",
  user: { id: "1", username: "owner", panelRole: "super-admin" },
  cloudPanel: { cookies: {} },
} as unknown as PanelActor;

describe("new Super Admin alerts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.users = [
      { id: "2", username: "dana", role: "user" },
      { id: "3", username: "root2", role: "admin" },
    ];
  });

  it("alerts when an account is created or promoted as a Super Admin", async () => {
    await managePanelUser(actor, {
      action: "add",
      username: "Lee",
      role: "super-admin",
    });
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "security.super-admin.added",
        title: "New Super Admin: lee",
        message: expect.stringContaining("owner created lee as a Super Admin."),
      }),
    );
    await managePanelUser(actor, {
      action: "update",
      username: "dana",
      role: "super-admin",
    });
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "owner promoted dana as a Super Admin.",
        ),
      }),
    );
    expect(mocks.notify).toHaveBeenCalledTimes(2);
  });

  it("stays quiet for other roles and for an existing Super Admin", async () => {
    await managePanelUser(actor, {
      action: "add",
      username: "sam",
      role: "manager",
    });
    await managePanelUser(actor, {
      action: "update",
      username: "root2",
      role: "super-admin",
    });
    expect(mocks.manageUser).toHaveBeenCalledTimes(2);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
