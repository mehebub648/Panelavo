import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getUptimeStats,
  recordUptimeChecks,
  removeUptimeHistory,
} from "./uptime-history";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-11T12:30:00Z");
let directory: string;
const previous = process.env.PANEL_DATA_DIR;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "uptime-history-"));
  process.env.PANEL_DATA_DIR = directory;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.PANEL_DATA_DIR;
  else process.env.PANEL_DATA_DIR = previous;
  await rm(directory, { recursive: true, force: true });
});

describe("uptime history", () => {
  it("summarizes the last day and month per website", async () => {
    await recordUptimeChecks([
      { domain: "Shop.example.test", at: NOW - 30 * 60_000, up: true, ms: 200 },
      { domain: "shop.example.test", at: NOW - 20 * 60_000, up: true, ms: 400 },
      { domain: "shop.example.test", at: NOW - 3 * HOUR, up: false },
      {
        domain: "shop.example.test",
        at: NOW - 3 * HOUR + 60_000,
        up: true,
        ms: 300,
      },
      // Outside the last 24 hours, inside the last 30 days.
      { domain: "shop.example.test", at: NOW - 5 * 24 * HOUR, up: false },
      { domain: "other.example.test", at: NOW, up: false },
    ]);
    const stats = await getUptimeStats("shop.example.test", NOW);
    expect(stats.day).toBe(75);
    expect(stats.month).toBe(60);
    expect(stats.responseMs).toBe(300);
    expect(stats.hours).toHaveLength(24);
    expect(stats.hours[23]).toBe(1);
    expect(stats.hours[20]).toBe(0.5);
    expect(stats.hours[0]).toBeNull();
  });

  it("keeps hourly buckets bounded and forgets deleted websites", async () => {
    const checks = Array.from({ length: 60 }, (_, index) => ({
      domain: "shop.example.test",
      at: NOW - index * HOUR,
      up: true,
      ms: 100,
    }));
    await recordUptimeChecks(checks);
    const stats = await getUptimeStats("shop.example.test", NOW);
    expect(stats.hours.every((share) => share === 1)).toBe(true);
    expect(stats.day).toBe(100);

    await removeUptimeHistory("SHOP.example.test");
    expect(await getUptimeStats("shop.example.test", NOW)).toEqual({
      day: undefined,
      month: undefined,
      responseMs: undefined,
      hours: Array(24).fill(null),
    });
  });
});
