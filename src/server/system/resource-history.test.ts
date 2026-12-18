import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cpuPercentages,
  ensureResourceSampler,
  getResourceHistory,
  parseCpuLine,
  parseLoadavg,
  rollUpHours,
} from "./resource-history";

describe("CPU steal", () => {
  // user nice system idle iowait irq softirq steal guest guest_nice
  const stat = (idle: number, steal: number) =>
    `cpu  1000 0 500 ${idle} 100 0 0 ${steal} 0 0\ncpu0 1 2 3 4 5 6 7 8 9 10\nintr 1\n`;

  it("reads steal from the aggregate line", () => {
    expect(parseCpuLine(stat(8000, 400))).toEqual({ total: 10000, idle: 8100, steal: 400 });
    expect(parseCpuLine("intr 1\n")).toBeNull();
  });

  it("reads the load averages", () => {
    expect(parseLoadavg("0.08 0.24 0.31 1/250 12345\n")).toEqual({ load1: 0.08, load5: 0.24, load15: 0.31 });
    expect(parseLoadavg("")).toBeNull();
  });

  it("turns two readings into busy and steal percentages", () => {
    const before = parseCpuLine(stat(8000, 400))!;
    // 1000 more jiffies: 600 idle, 150 stolen, 250 busy in the guest.
    const after = { total: before.total + 1000, idle: before.idle + 600, steal: before.steal + 150 };
    expect(cpuPercentages(before, after)).toEqual({ cpu: 40, steal: 15 });
    expect(cpuPercentages(undefined, after)).toBeNull();
    expect(cpuPercentages(after, after)).toBeNull();
    // Counters primed by an older module copy have no steal yet.
    expect(cpuPercentages({ total: before.total, idle: before.idle }, after)).toEqual({ cpu: 40, steal: undefined });
  });
});

describe("resource history sampler", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "resource-history-"));
    process.env.PANEL_DATA_DIR = dir;
  });

  afterAll(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(dir, { recursive: true, force: true });
  });

  it("collects an initial sample with sane percentages", async () => {
    await ensureResourceSampler();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const points = await getResourceHistory();
    expect(points.length).toBeGreaterThanOrEqual(1);
    const point = points[points.length - 1];
    expect(point.t).toBeGreaterThan(Date.now() - 60_000);
    for (const value of [point.cpu, point.mem, point.disk]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
  });
});

describe("hourly resource history", () => {
  const HOUR = 3_600_000;
  const START = Date.parse("2026-12-11T09:00:00Z");
  const minute = (hour: number, index: number, cpu: number) => ({
    t: START + hour * HOUR + index * 60_000,
    cpu,
    mem: 50,
    disk: 40,
  });

  it("averages each finished hour once and leaves the current hour", () => {
    const points = [
      minute(0, 10, 10),
      minute(0, 20, 30),
      minute(1, 5, 50),
      minute(2, 1, 90), // The current hour.
    ];
    const now = START + 2 * HOUR + 2 * 60_000;
    const hourly = rollUpHours(points, [], now);
    expect(hourly).toEqual([
      { t: START, cpu: 20, mem: 50, disk: 40 },
      { t: START + HOUR, cpu: 50, mem: 50, disk: 40 },
    ]);
    expect(rollUpHours(points, hourly, now)).toEqual(hourly);
    expect(rollUpHours(points, hourly, now + HOUR)).toHaveLength(3);
  });

  it("averages steal over the points that have it", () => {
    const points = [{ ...minute(0, 1, 10) }, { ...minute(0, 2, 10), steal: 4 }, { ...minute(0, 3, 10), steal: 8 }];
    expect(rollUpHours(points, [], START + HOUR)).toEqual([{ t: START, cpu: 10, mem: 50, disk: 40, steal: 6, stealMax: 8 }]);
  });

  it("averages load over the points that have it", () => {
    const points = [{ ...minute(0, 1, 10) }, { ...minute(0, 2, 10), load1: 1, load5: 0.5, load15: 0.25 }, { ...minute(0, 3, 10), load1: 2, load5: 1, load15: 0.5 }];
    expect(rollUpHours(points, [], START + HOUR)).toEqual([{ t: START, cpu: 10, mem: 50, disk: 40, load1: 1.5, load5: 0.75, load15: 0.38 }]);
  });

  it("keeps 30 days of hours", () => {
    const stored = Array.from({ length: 720 }, (_, index) => ({
      t: START - (720 - index) * HOUR,
      cpu: 1,
      mem: 1,
      disk: 1,
    }));
    const hourly = rollUpHours([minute(0, 0, 5)], stored, START + HOUR);
    expect(hourly).toHaveLength(720);
    expect(hourly.at(-1)).toEqual({ t: START, cpu: 5, mem: 50, disk: 40 });
    expect(hourly[0].t).toBe(stored[1].t);
  });
});
