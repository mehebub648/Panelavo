import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ renameConnectedServer: vi.fn() }));
vi.mock("@/server/fleet/service", () => ({
  getFleetPublicState: vi.fn(),
  disconnectFleetNodeFromHub: vi.fn(),
  disconnectNodeFromHub: vi.fn(),
  renameConnectedServer: mocks.renameConnectedServer,
}));
vi.mock("@/server/security/log", () => ({
  audit: vi.fn(),
  auditContext: vi.fn(() => ({})),
}));

import {
  manageServerConnections,
  RETIRED_CONNECTION_MESSAGE,
} from "./connections";

const actor = (panelRole: string) =>
  ({ user: { id: "u1", username: "admin", panelRole } }) as never;
const id = "43ac18c4-e183-4e0b-9fcb-e333bb71e171";

describe("server connections", () => {
  it.each(["generate-token", "submit-token"])(
    "refuses the retired %s action",
    async (action) => {
      await expect(
        manageServerConnections(actor("super-admin"), {
          action,
          token: "pnl_fleet_".padEnd(60, "x"),
        }),
      ).rejects.toMatchObject({
        status: 410,
        message: RETIRED_CONNECTION_MESSAGE,
      });
    },
  );

  it("still renames existing connections", async () => {
    await expect(
      manageServerConnections(actor("super-admin"), {
        action: "rename",
        id,
        nickname: "Primary",
      }),
    ).resolves.toEqual({ renamed: true });
    expect(mocks.renameConnectedServer).toHaveBeenCalledWith(id, "Primary");
  });

  it("requires a Super Admin", async () => {
    await expect(
      manageServerConnections(actor("admin"), { action: "rename", id }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
