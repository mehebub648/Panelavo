import { describe, expect, it } from "vitest";
import { addHeartbeat, HEARTBEAT_MS, summarizeUptime } from "./panel-uptime";

const HOUR = 3_600_000;

describe("panel uptime record", () => {
  it("joins regular heartbeats and starts a new period after a gap", () => {
    const periods: { from: number; to: number }[] = [];
    const start = 1_000 * HOUR;
    for (let at = start; at <= start + HOUR; at += HEARTBEAT_MS) addHeartbeat(periods, at);
    expect(periods).toEqual([{ from: start, to: start + HOUR }]);
    addHeartbeat(periods, start + 3 * HOUR);
    expect(periods).toHaveLength(2);
    // A clock that went backwards never shortens a period.
    addHeartbeat(periods, start);
    expect(periods.at(-1)).toEqual({ from: start + 3 * HOUR, to: start + 3 * HOUR });
  });

  it("drops periods older than ninety days", () => {
    const periods = [{ from: 0, to: HOUR }];
    addHeartbeat(periods, 100 * 24 * HOUR);
    expect(periods).toEqual([{ from: 100 * 24 * HOUR, to: 100 * 24 * HOUR }]);
  });

  it("reports percentages since the record began, outages and the current run", () => {
    const now = 1_000 * HOUR;
    const periods = [
      { from: now - 10 * HOUR, to: now - 6 * HOUR },
      { from: now - 5 * HOUR, to: now - 2 * 60_000 },
    ];
    const summary = summarizeUptime(periods, now);
    expect(summary.upSince).toBe(now - 5 * HOUR);
    expect(summary.recordedSince).toBe(now - 10 * HOUR);
    expect(summary.percent.day).toBe(90);
    expect(summary.percent.month).toBe(90);
    expect(summary.outages).toEqual([{ from: now - 6 * HOUR, to: now - 5 * HOUR }]);
    expect(periods[1]!.to).toBe(now - 2 * 60_000);
  });

  it("has no percentages before the first heartbeat", () => {
    expect(summarizeUptime([], 5)).toEqual({
      upSince: 5,
      recordedSince: 5,
      percent: { day: null, week: null, month: null },
      outages: [],
    });
  });
});
