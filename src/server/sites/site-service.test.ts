import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ status: vi.fn(), createSite: vi.fn() }));
vi.mock("@/server/network/system-status", () => ({
  getSystemStatus: mocks.status,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ createSite: mocks.createSite }),
}));
import { createManagedSite } from "./site-service";

describe("generated website DNS preflight", () => {
  beforeEach(() => vi.clearAllMocks());
  it("refuses creation before allocating or creating anything when DNS is unhealthy", async () => {
    mocks.status.mockResolvedValue({ ready: false });
    await expect(
      createManagedSite(
        {
          user: { id: "owner", username: "owner", canCreateSites: true },
          cloudPanel: { cookies: {} },
          authentication: "session",
        },
        { type: "static" } as Parameters<typeof createManagedSite>[1],
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(
        "Generated website addresses are not ready",
      ),
    });
    expect(mocks.createSite).not.toHaveBeenCalled();
  });
});
