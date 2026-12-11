import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runScheduledBackup: vi.fn(),
  getSiteRootOverride: vi.fn(),
  getOffsiteDestination: vi.fn(),
  uploadOffsiteBackup: vi.fn(),
  audit: vi.fn(),
  sendNotification: vi.fn(),
  assertDiskGrowthAllowed: vi.fn(),
}));

vi.mock("@/server/cloudpanel/live-client", () => ({
  runScheduledBackup: mocks.runScheduledBackup,
}));
vi.mock("@/server/sites/site-root-overlay", () => ({
  getSiteRootOverride: mocks.getSiteRootOverride,
}));
vi.mock("./offsite", () => ({
  getOffsiteDestination: mocks.getOffsiteDestination,
  uploadOffsiteBackup: mocks.uploadOffsiteBackup,
}));
vi.mock("@/server/security/log", () => ({ audit: mocks.audit }));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: mocks.sendNotification,
}));
vi.mock("@/server/system/storage-hygiene", () => ({
  assertDiskGrowthAllowed: mocks.assertDiskGrowthAllowed,
}));

import { getBackupSchedule, saveBackupSchedule } from "./schedule";
import { runBackupScheduler } from "./scheduler";

describe("backup scheduler retries", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-backup-scheduler-"));
    process.env.PANEL_DATA_DIR = directory;
    vi.clearAllMocks();
    mocks.getSiteRootOverride.mockResolvedValue(undefined);
    mocks.getOffsiteDestination.mockResolvedValue(null);
    mocks.assertDiskGrowthAllowed.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });

  it("backs up every due site in one cycle, one after another", async () => {
    const sites = ["a.example.com", "b.example.com", "c.example.com"];
    for (const site of sites)
      await saveBackupSchedule(site, { enabled: true, frequency: "daily", hour: 2, retention: 5 });
    let running = 0;
    mocks.runScheduledBackup.mockImplementation(async ({ domain }: { domain: string }) => {
      running += 1;
      expect(running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return domain === "b.example.com" ? { skipped: true } : { backupId: `backup-${domain.split(".")[0]}` };
    });

    await runBackupScheduler(new Date("2026-08-03T02:15:00.000Z"));

    // The busy site is retried later, not again within the same cycle.
    expect(mocks.runScheduledBackup.mock.calls.map(([input]) => input.domain).sort()).toEqual(sites);
    expect((await getBackupSchedule("a.example.com"))?.lastOutcome).toBe("success");
    expect((await getBackupSchedule("b.example.com"))?.lastOutcome).toBe("retrying");
    expect((await getBackupSchedule("c.example.com"))?.lastOutcome).toBe("success");
  });

  it("retries a busy site and alerts only after the bounded final attempt", async () => {
    await saveBackupSchedule("example.com", {
      enabled: true,
      frequency: "daily",
      hour: 2,
      retention: 5,
    });
    mocks.runScheduledBackup.mockResolvedValue({ skipped: true });

    const started = new Date("2026-08-03T02:15:00.000Z");
    await runBackupScheduler(started);
    expect(await getBackupSchedule("example.com")).toMatchObject({
      lastOutcome: "retrying",
      lastMessage: expect.stringContaining("Attempt 1 of 3"),
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();

    await runBackupScheduler(new Date(started.getTime() + 5 * 60_000));
    expect(await getBackupSchedule("example.com")).toMatchObject({
      lastOutcome: "retrying",
      lastMessage: expect.stringContaining("Attempt 2 of 3"),
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();

    await runBackupScheduler(new Date(started.getTime() + 10 * 60_000));
    expect(await getBackupSchedule("example.com")).toMatchObject({
      lastOutcome: "failed",
      lastMessage: expect.stringContaining("failed after 3 attempts"),
    });
    expect(mocks.runScheduledBackup).toHaveBeenCalledTimes(3);
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("retries off-site upload without capturing the scheduled slot again", async () => {
    await saveBackupSchedule("example.com", {
      enabled: true,
      frequency: "daily",
      hour: 2,
      retention: 5,
    });
    mocks.runScheduledBackup.mockResolvedValue({
      skipped: false,
      backupId: "slot-backup",
    });
    mocks.getOffsiteDestination.mockResolvedValue({ enabled: true });
    mocks.uploadOffsiteBackup
      .mockRejectedValueOnce(new Error("Object storage is unavailable."))
      .mockResolvedValueOnce(undefined);

    const started = new Date("2026-08-03T02:15:00.000Z");
    await runBackupScheduler(started);
    expect(await getBackupSchedule("example.com")).toMatchObject({
      lastOutcome: "retrying",
      lastBackupId: "slot-backup",
    });

    await runBackupScheduler(new Date(started.getTime() + 5 * 60_000));
    expect(await getBackupSchedule("example.com")).toMatchObject({
      lastOutcome: "success",
      lastBackupId: "slot-backup",
    });
    expect(mocks.runScheduledBackup).toHaveBeenCalledTimes(1);
    expect(mocks.runScheduledBackup).toHaveBeenCalledWith(
      expect.objectContaining({ slot: "2026-08-03" }),
    );
    expect(mocks.uploadOffsiteBackup).toHaveBeenCalledTimes(2);
    expect(mocks.uploadOffsiteBackup).toHaveBeenNthCalledWith(
      2,
      "example.com",
      "slot-backup",
    );
  });
});
