import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
}));

vi.mock("./schedule", () => ({
  claimDueBackupSchedules: mocks.claim,
  completeBackupSchedule: vi.fn(),
  retryBackupSchedule: vi.fn(),
}));
vi.mock("@/server/health/scheduler-progress", () => ({
  trackSchedulerCycle: vi.fn((_: string, work: () => Promise<unknown>) =>
    work(),
  ),
}));
vi.mock("@/server/cloudpanel/live-client", () => ({
  runScheduledBackup: vi.fn(),
}));
vi.mock("@/server/security/log", () => ({ audit: vi.fn() }));
vi.mock("@/server/sites/site-root-overlay", () => ({
  getSiteRootOverride: vi.fn(),
}));
vi.mock("./offsite", () => ({
  getOffsiteDestination: vi.fn(),
  uploadOffsiteBackup: vi.fn(),
}));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: vi.fn(),
}));
vi.mock("@/server/system/storage-hygiene", () => ({
  assertDiskGrowthAllowed: vi.fn(),
}));

import { ensureBackupScheduler } from "./scheduler";

type SchedulerState = { timer?: NodeJS.Timeout; running: boolean };
const schedulerState = () =>
  (
    globalThis as typeof globalThis & {
      __panelBackupScheduler?: SchedulerState;
    }
  ).__panelBackupScheduler;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.claim.mockRejectedValue(new Error("schedule store unavailable"));
  const state = schedulerState();
  if (state) {
    state.timer = undefined;
    state.running = false;
  }
});

afterEach(() => {
  const state = schedulerState();
  if (state?.timer) clearInterval(state.timer);
  if (state) {
    state.timer = undefined;
    state.running = false;
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("contains startup and interval rejections after progress records failure", async () => {
  ensureBackupScheduler();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.claim).toHaveBeenCalledTimes(2);
});
