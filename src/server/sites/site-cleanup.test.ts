import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  removeOffsiteDestination: vi.fn(),
  removeBackupSchedule: vi.fn(),
  setDeployHooks: vi.fn(),
  removeStoredDeploymentSettings: vi.fn(),
  forgetSiteMoves: vi.fn(),
  removeUptime: vi.fn(),
  removeUptimeHistory: vi.fn(),
  removeSiteLabel: vi.fn(),
  removeSiteMeta: vi.fn(),
  removeSiteRootOverride: vi.fn(),
  removeSiteTypeOverride: vi.fn(),
}));
vi.mock("@/server/backups/offsite", () => ({
  removeOffsiteDestination: mocks.removeOffsiteDestination,
}));
vi.mock("@/server/backups/schedule", () => ({
  removeBackupSchedule: mocks.removeBackupSchedule,
}));
vi.mock("@/server/deploy/hooks", () => ({
  setDeployHooks: mocks.setDeployHooks,
}));
vi.mock("@/server/deploy/settings-store", () => ({
  removeStoredDeploymentSettings: mocks.removeStoredDeploymentSettings,
}));
vi.mock("@/server/moves/store", () => ({
  forgetSiteMoves: mocks.forgetSiteMoves,
}));
vi.mock("@/server/monitoring/store", () => ({
  removeUptime: mocks.removeUptime,
}));
vi.mock("@/server/monitoring/uptime-history", () => ({
  removeUptimeHistory: mocks.removeUptimeHistory,
}));
vi.mock("@/server/sites/site-labels", () => ({
  removeSiteLabel: mocks.removeSiteLabel,
}));
vi.mock("@/server/sites/site-meta", () => ({
  removeSiteMeta: mocks.removeSiteMeta,
}));
vi.mock("@/server/sites/site-root-overlay", () => ({
  removeSiteRootOverride: mocks.removeSiteRootOverride,
}));
vi.mock("@/server/sites/site-type-overlay", () => ({
  removeSiteTypeOverride: mocks.removeSiteTypeOverride,
}));

import { forgetDeletedSite } from "./site-cleanup";

describe("forgetDeletedSite", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks))
      mock.mockReset().mockResolvedValue(undefined);
  });

  it("clears every per-site store", async () => {
    await forgetDeletedSite("shop.example.com");
    for (const [name, mock] of Object.entries(mocks))
      expect(mock, name).toHaveBeenCalledWith(
        "shop.example.com",
        ...(name === "setDeployHooks" ? [[]] : []),
      );
  });

  it("keeps clearing the rest when one store fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.removeBackupSchedule.mockRejectedValue(new Error("disk full"));
    await expect(
      forgetDeletedSite("shop.example.com"),
    ).resolves.toBeUndefined();
    expect(mocks.removeUptime).toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      "Could not clear the backup schedule of deleted site shop.example.com:",
      expect.any(Error),
    );
    error.mockRestore();
  });
});
