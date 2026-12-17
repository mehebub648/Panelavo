import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  history: vi.fn(),
  hourly: vi.fn(),
}));
vi.mock("@/server/auth/require-user", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/server/system/resource-history", () => ({
  getResourceHistory: mocks.history,
  getHourlyResourceHistory: mocks.hourly,
}));
vi.mock("@/server/monitoring/store", () => ({
  getMonitoringSettings: async () => ({ resources: { steal: 10 } }),
}));
vi.mock("@/server/system/steal-report", async (original) => ({
  ...(await original<typeof import("@/server/system/steal-report")>()),
  stealReportServer: async () => ({ hostname: "vps1", ipv4: [], ipv6: [], virtualization: "", vcpus: 2, cpuModel: "", os: "Linux", kernel: "6" }),
}));

import { GET } from "./route";

const get = (query: string) =>
  GET(new NextRequest(`https://server.example/api/server/resources/steal-report${query}`));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireUser.mockResolvedValue({ user: { panelRole: "super-admin" } });
  mocks.history.mockResolvedValue([{ t: Date.parse("2026-12-16T10:00:00Z"), cpu: 20, mem: 1, disk: 1, steal: 4 }]);
  mocks.hourly.mockResolvedValue([]);
});

it("downloads the minute report as text", async () => {
  const response = await get("?range=day&format=txt");
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="cpu-steal-vps1-24h-\d{8}-\d{4}\.txt"$/);
  expect(await response.text()).toContain("CPU STEAL TIME REPORT");
  expect(mocks.hourly).not.toHaveBeenCalled();
});

it("downloads hourly data as CSV", async () => {
  const response = await get("?range=month&format=csv");
  expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  expect(await response.text()).toBe("hour_start_utc,steal_avg_percent,steal_peak_minute_percent,own_cpu_avg_percent\r\n");
});

it("is for administrators only", async () => {
  mocks.requireUser.mockResolvedValue({ user: { panelRole: "user" } });
  expect((await get("?range=day")).status).toBe(403);
});
