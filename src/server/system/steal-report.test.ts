import { describe, expect, it } from "vitest";
import { buildStealReport, stealReportFilename } from "./steal-report";

const START = Date.parse("2026-12-16T10:00:00Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const server = {
  hostname: "vps1.example.com",
  ipv4: ["203.0.113.10"],
  ipv6: [],
  virtualization: "QEMU / Standard PC (virtual machine: CPU reports the hypervisor flag)",
  vcpus: 4,
  cpuModel: "AMD EPYC 7543",
  os: "Ubuntu 24.04 LTS",
  kernel: "6.8.0",
};
const minute = (index: number, steal: number | undefined, cpu = 20) => ({
  t: START + index * MINUTE,
  cpu,
  mem: 30,
  disk: 40,
  ...(steal === undefined ? {} : { steal }),
});

describe("CPU steal report", () => {
  // 0-4 calm, 5-7 high, minute 8 missing, 9 high, 10 calm.
  const points = [
    minute(-1, undefined),
    ...[1, 2, 1, 2, 1].map((steal, index) => minute(index, steal)),
    minute(5, 12, 30),
    minute(6, 25, 40),
    minute(7, 14, 30),
    minute(9, 11, 30),
    minute(10, 2),
  ];
  const report = buildStealReport({ points, range: "day", server, threshold: 10, now: START + 11 * MINUTE });

  it("identifies the server and explains the method", () => {
    expect(report.text).toContain("Hostname:               vps1.example.com");
    expect(report.text).toContain("Public IPv4:            203.0.113.10");
    expect(report.text).toContain("vCPUs:                  4 (AMD EPYC 7543)");
    expect(report.text).toContain('"st" value shown by top, vmstat and mpstat');
    expect(report.text).toContain("Period:                 2026-12-16 10:00 UTC to 2026-12-16 10:11 UTC (11 min)");
  });

  it("summarises, lists periods above the threshold and gaps", () => {
    expect(report.text).toContain("Samples recorded:       10 of 11 expected (1 missing, see GAPS)");
    expect(report.text).toContain("Highest:                25.0% at 2026-12-16 10:06 UTC");
    expect(report.text).toContain("At or above 10%:        4 min (40.0% of samples)");
    // A gap splits the high run in two.
    expect(report.text).toMatch(/2026-12-16 10:05 +2026-12-16 10:08 +3 min +17\.0% +25\.0%/);
    expect(report.text).toMatch(/2026-12-16 10:09 +2026-12-16 10:10 +1 min +11\.0% +11\.0%/);
    expect(report.text).toContain("2026-12-16 10:08 UTC to 2026-12-16 10:09 UTC (1 min)");
    // Own CPU excludes steal; samples without steal are left out.
    expect(report.text).toMatch(/2026-12-16 10:06 +25\.0% +15\.0%/);
    expect(report.text).not.toContain("2026-12-16 09:59");
  });

  it("exports the same rows as CSV", () => {
    const lines = report.csv.trim().split("\r\n");
    expect(lines[0]).toBe("time_utc,steal_percent,own_cpu_percent");
    expect(lines).toHaveLength(11);
    expect(lines).toContain("2026-12-16T10:06:00Z,25.0,15.0");
  });

  it("reports hourly averages with the worst minute", () => {
    const hourly = buildStealReport({
      points: [
        { t: START, cpu: 20, mem: 1, disk: 1, steal: 3 },
        { t: START + HOUR, cpu: 30, mem: 1, disk: 1, steal: 12, stealMax: 40 },
      ],
      range: "month",
      server,
      threshold: 10,
      now: START + 3 * HOUR,
    });
    expect(hourly.text).toContain("Highest minute:         40.0% in the hour from 2026-12-16 11:00 UTC");
    expect(hourly.text).toMatch(/2026-12-16 10:00 +3\.0% +n\/a +17\.0%/);
    expect(hourly.text).toContain("hours recorded before Panelavo v0.1.340");
    expect(hourly.csv).toContain("2026-12-16T11:00:00Z,12.0,40.0,18.0");
    expect(hourly.csv).toContain("2026-12-16T10:00:00Z,3.0,,17.0");
  });

  it("says so when there are no steal samples yet", () => {
    const empty = buildStealReport({ points: [minute(0, undefined)], range: "day", server, threshold: 10, now: START });
    expect(empty.text).toContain("No steal samples in this period yet.");
    expect(empty.csv).toBe("time_utc,steal_percent,own_cpu_percent\r\n");
  });

  it("names files after the host, range and time", () => {
    expect(stealReportFilename("VPS1.Example.com", "day", START, "txt")).toBe("cpu-steal-vps1.example.com-24h-20261216-1000.txt");
    expect(stealReportFilename('a"b/c', "month", START, "csv")).toBe("cpu-steal-a-b-c-30d-20261216-1000.csv");
  });
});
