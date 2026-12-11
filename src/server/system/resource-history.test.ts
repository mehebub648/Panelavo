import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureResourceSampler,
  getResourceHistory,
  rollUpHours,
} from "./resource-history";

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
