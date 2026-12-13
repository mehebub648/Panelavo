import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  claimDueUptime,
  getUpdateMonitorState,
  updateUptimeState,
} from "./store";
import { sendNotification } from "@/server/notifications/send";
import {
  checkServerExpiry,
  probeSite,
  runMonitoringScheduler,
} from "./scheduler";
import {
  claimServerExpiryAlert,
  getServerProfile,
} from "@/server/settings/store";
import { recordUptimeChecks } from "./uptime-history";

vi.mock("./store", () => ({
  claimDueUptime: vi.fn(),
  getUpdateMonitorState: vi.fn(),
  saveUpdateMonitorState: vi.fn(),
  updateSslState: vi.fn(),
  updateUptimeState: vi.fn(),
}));
vi.mock("@/server/settings/store", () => ({
  getServerProfile: vi.fn(async () => ({ nickname: "", expiresOn: "" })),
  claimServerExpiryAlert: vi.fn(async () => true),
  serverDisplayIdentity: (profile: { nickname: string; cloudLabel?: string }) => ({
    nickname: profile.nickname || profile.cloudLabel || "",
  }),
}));
vi.mock("./uptime-history", () => ({
  recordUptimeChecks: vi.fn(async () => undefined),
}));
vi.mock("@/server/notifications/send", () => ({ sendNotification: vi.fn() }));
vi.mock("@/server/system/resource-history", () => ({
  ensureResourceSampler: vi.fn(),
}));
vi.mock("@/server/health/scheduler-progress", () => ({
  trackSchedulerCycle: vi.fn((_: string, work: () => Promise<unknown>) =>
    work(),
  ),
}));
vi.mock("@/server/updates/panel-updater", () => ({ getUpdateState: vi.fn() }));
vi.mock("@/server/cloudpanel/live-client", () => ({
  getHostMaintenanceStatus: vi.fn().mockResolvedValue({
    rebootRequired: false,
    securityUpdates: 0,
    unattendedUpgrades: true,
  }),
}));
const fetcher = vi.fn();
const cancel = vi.fn().mockResolvedValue(undefined);
const response = (status = 200) => ({ status, body: { cancel } });
function sites(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    domain: `site${i}.example.com`,
    config: { enabled: true, intervalMinutes: 5 },
    settings: { sslEnabled: false, uptimeFailureSamples: 3 },
  })) as Awaited<ReturnType<typeof claimDueUptime>>;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetcher);
  fetcher.mockReset().mockResolvedValue(response());
  vi.mocked(claimDueUptime).mockResolvedValue(sites(1));
  vi.mocked(getUpdateMonitorState).mockResolvedValue({
    settings: { updatesEnabled: false },
    state: {},
  } as Awaited<ReturnType<typeof getUpdateMonitorState>>);
  vi.mocked(updateUptimeState).mockImplementation(async (_, fn) =>
    fn({ status: "unknown", failures: 0, alerted: false }, {} as never),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("limits concurrency to four and progresses past a slow first website", async () => {
  vi.mocked(claimDueUptime).mockResolvedValue(sites(7));
  const pending: Array<() => void> = [];
  let active = 0;
  let peak = 0;
  fetcher.mockImplementation(
    () =>
      new Promise((resolve) => {
        peak = Math.max(peak, ++active);
        pending.push(() => {
          active--;
          resolve(response());
        });
      }),
  );
  const run = runMonitoringScheduler();
  await vi.waitFor(() => expect(pending).toHaveLength(4));
  await runMonitoringScheduler(); // Existing whole-sweep guard still applies.
  expect(pending).toHaveLength(4);
  pending[1]();
  await vi.waitFor(() => expect(pending).toHaveLength(5));
  pending[2]();
  pending[3]();
  await vi.waitFor(() => expect(pending).toHaveLength(7));
  pending[0]();
  pending[4]();
  pending[5]();
  pending[6]();
  await run;
  expect(peak).toBe(4);
  expect(updateUptimeState).toHaveBeenCalledTimes(7);
  expect(cancel).toHaveBeenCalledTimes(7);
});

it("records the whole pass's checks with response times in one write", async () => {
  vi.mocked(claimDueUptime).mockResolvedValue(sites(2));
  fetcher
    .mockResolvedValueOnce(response(200))
    .mockResolvedValueOnce(response(503));
  await runMonitoringScheduler();
  expect(recordUptimeChecks).toHaveBeenCalledTimes(1);
  const checks = vi.mocked(recordUptimeChecks).mock.calls[0][0];
  expect(checks.map(({ domain, up }) => [domain, up]).sort()).toEqual([
    ["site0.example.com", true],
    ["site1.example.com", false],
  ]);
  expect(checks.every((check) => Number.isFinite(check.ms))).toBe(true);
});

it("continues the batch after one site's persistence failure", async () => {
  vi.mocked(claimDueUptime).mockResolvedValue(sites(6));
  vi.mocked(updateUptimeState).mockRejectedValueOnce(new Error("site failure"));
  await expect(runMonitoringScheduler()).rejects.toThrow(
    "website checks could not be saved",
  );
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(updateUptimeState).toHaveBeenCalledTimes(6);
});

it("preserves failure thresholds and recovery notifications", async () => {
  vi.mocked(claimDueUptime).mockResolvedValue(sites(2));
  fetcher
    .mockResolvedValueOnce(response(503))
    .mockResolvedValueOnce(response(200));
  vi.mocked(updateUptimeState).mockImplementation(async (domain, fn) =>
    fn(
      domain.startsWith("site0")
        ? { status: "unknown", failures: 2, alerted: false }
        : { status: "down", failures: 3, alerted: true },
      {} as never,
    ),
  );
  await runMonitoringScheduler();
  expect(sendNotification).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "uptime.down",
      site: "site0.example.com",
    }),
  );
  expect(sendNotification).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "uptime.recovery",
      site: "site1.example.com",
    }),
  );
});

it("bounds a probe and treats an unreachable website as down", async () => {
  fetcher.mockRejectedValueOnce(new Error("timed out"));
  expect(await probeSite("site.example.com")).toEqual({
    up: false,
    message: "timed out",
  });
  expect(fetcher).toHaveBeenCalledWith(
    "https://site.example.com/",
    expect.objectContaining({
      redirect: "manual",
      signal: expect.any(AbortSignal),
    }),
  );
});

it("alerts once per stage as the server expiry date approaches", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  vi.mocked(getServerProfile).mockResolvedValue({
    nickname: "Staging",
    expiresOn: "2026-12-23",
    location: "",
    cloudLabel: "Server 2",
    cloudLocation: "",
  });
  await checkServerExpiry(now);
  expect(claimServerExpiryAlert).toHaveBeenCalledWith("2026-12-23", "critical");
  expect(sendNotification).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Staging expires in 10 days",
      severity: "critical",
      event: "server.expiry.critical",
    }),
  );
  vi.mocked(sendNotification).mockClear();
  vi.mocked(claimServerExpiryAlert).mockResolvedValueOnce(false);
  await checkServerExpiry(now);
  expect(sendNotification).not.toHaveBeenCalled();
  vi.mocked(getServerProfile).mockResolvedValue({
    nickname: "",
    expiresOn: "2027-06-01",
    location: "",
    cloudLabel: "",
    cloudLocation: "",
  });
  await checkServerExpiry(now);
  expect(sendNotification).not.toHaveBeenCalled();
});
