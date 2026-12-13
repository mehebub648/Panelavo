import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  statfs: vi.fn(),
  hygiene: vi.fn(),
  notify: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ statfs: mocks.statfs }));
vi.mock("@/server/cloudpanel/live-client", () => ({
  runStorageHygiene: mocks.hygiene,
}));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: mocks.notify,
}));
vi.mock("@/server/health/scheduler-progress", () => ({
  trackSchedulerCycle: (_: string, work: () => Promise<unknown>) => work(),
}));

import { runStorageHygieneScheduler } from "./storage-hygiene";

// 100 GB disk, `used` GB used.
const disk = (used: number) => ({
  blocks: 100_000_000,
  bsize: 1000,
  bfree: (100 - used) * 1_000_000,
  bavail: (100 - used) * 1_000_000,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.hygiene.mockResolvedValue({ blocked: false, reason: null });
});

it("answers from statfs without the broker while the disk is comfortably free", async () => {
  mocks.statfs.mockResolvedValue(disk(40));
  await runStorageHygieneScheduler();
  expect(mocks.hygiene).not.toHaveBeenCalled();
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("calls the broker cleanup from 75% used", async () => {
  mocks.statfs.mockResolvedValue(disk(80));
  await runStorageHygieneScheduler();
  expect(mocks.hygiene).toHaveBeenCalledTimes(1);
});
