import { readFile } from "node:fs/promises";
import type { ResourceHistoryPoint } from "@/types/cloudpanel";
import { localServerFacts } from "@/server/network/local-server-facts";
import { publicIpv6Addresses } from "@/server/network/server-information";

// A CPU steal report a VPS provider's support team can check on its own: who
// the server is, what was measured and how, a summary, the periods above the
// alert threshold, sampling gaps, and every sample. All times are UTC.

export type StealReportRange = "day" | "month";

export type StealReportServer = {
  hostname: string;
  ipv4: string[];
  ipv6: string[];
  virtualization: string;
  vcpus: number;
  cpuModel: string;
  os: string;
  kernel: string;
};

type Row = { t: number; steal: number; peak?: number; own: number };

const MINUTE = 60_000;
const HOUR = 3_600_000;
const round = (value: number) => Math.round(value * 10) / 10;
const pct = (value: number) => `${round(value).toFixed(1)}%`;

/** `2026-12-17 04:10` in UTC. */
export function utc(t: number) {
  return new Date(t).toISOString().slice(0, 16).replace("T", " ");
}

function duration(ms: number) {
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return `${days} d ${hours % 24} h`;
}

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function rowsFrom(points: ResourceHistoryPoint[]): Row[] {
  return points
    .filter((point) => typeof point.steal === "number")
    .map((point) => ({
      t: point.t,
      steal: point.steal!,
      ...(point.stealMax !== undefined ? { peak: point.stealMax } : {}),
      // The CPU figure counts steal as busy time; the server's own use excludes it.
      own: round(Math.max(0, point.cpu - point.steal!)),
    }));
}

/** Runs of consecutive rows at or above `threshold`; a sampling gap ends a run. */
function periods(rows: Row[], threshold: number, step: number) {
  const runs: Row[][] = [];
  let current: Row[] = [];
  for (const row of rows) {
    const previous = current.at(-1);
    const contiguous = previous && row.t - previous.t <= step * 1.5;
    if (row.steal >= threshold) {
      if (current.length && !contiguous) {
        runs.push(current);
        current = [];
      }
      current.push(row);
    } else if (current.length) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length) runs.push(current);
  return runs.map((run) => ({
    start: run[0].t,
    end: run.at(-1)!.t + step,
    average: run.reduce((sum, row) => sum + row.steal, 0) / run.length,
    peak: Math.max(...run.map((row) => row.peak ?? row.steal)),
  }));
}

function gaps(rows: Row[], step: number) {
  const found: { from: number; to: number }[] = [];
  for (let index = 1; index < rows.length; index++) {
    if (rows[index].t - rows[index - 1].t > step * 1.5)
      found.push({ from: rows[index - 1].t + step, to: rows[index].t });
  }
  return found;
}

/** Fixed-width columns; the first `left` columns (times) align left, numbers right. */
const table = (header: string[], body: string[][], widths: number[], left = 1) =>
  [header, ...body]
    .map((cells) => cells.map((cell, index) => (index < left ? cell.padEnd(widths[index]) : cell.padStart(widths[index]))).join("  ").trimEnd())
    .join("\n");

export function buildStealReport(input: {
  points: ResourceHistoryPoint[];
  range: StealReportRange;
  server: StealReportServer;
  threshold: number;
  now: number;
}) {
  const { range, server, threshold, now } = input;
  const hourly = range === "month";
  const step = hourly ? HOUR : MINUTE;
  const rows = rowsFrom(input.points);
  const lines: string[] = [];
  const field = (label: string, value: string) => lines.push(`${`${label}:`.padEnd(24)}${value}`);
  const section = (title: string) => lines.push("", title, "-".repeat(title.length));

  lines.push("CPU STEAL TIME REPORT", "=====================");
  field("Generated", `${utc(now)} UTC`);
  if (rows.length)
    field(
      "Period",
      `${utc(rows[0].t)} UTC to ${utc(rows.at(-1)!.t + step)} UTC (${duration(rows.at(-1)!.t + step - rows[0].t)})`,
    );
  field("Resolution", hourly ? "one row per hour (average of one-minute samples, plus the highest minute)" : "one sample per minute");

  section("SERVER");
  field("Hostname", server.hostname || "unknown");
  field("Public IPv4", server.ipv4.join(", ") || "none found");
  if (server.ipv6.length) field("Public IPv6", server.ipv6.join(", "));
  field("Virtualization", server.virtualization || "unknown");
  field("vCPUs", `${server.vcpus}${server.cpuModel ? ` (${server.cpuModel})` : ""}`);
  field("Operating system", server.os);
  field("Kernel", server.kernel);

  section("WHAT THIS MEASURES");
  lines.push(
    "CPU steal time is the share of time this virtual machine's vCPUs were ready to",
    "run but the hypervisor gave the physical CPU to something else (other guests or",
    "the host). It is the \"st\" value shown by top, vmstat and mpstat. Nothing inside",
    "the virtual machine can cause or reduce it: it shows contention on the host.",
    "",
    "Method: the Linux kernel's steal counter (8th value of the \"cpu\" line in",
    "/proc/stat) and the total CPU time counters, read every 60 seconds by the",
    "Panelavo panel running on this server. Steal % = steal time / total CPU time",
    `across all ${server.vcpus} vCPUs in the interval, so 100% means every vCPU was stolen`,
    "for the whole interval. \"Own CPU %\" is the CPU this server itself used in the",
    "same interval (busy time minus steal). All times are UTC. Missing samples are",
    "listed under GAPS and are never filled in.",
  );

  if (!rows.length) {
    section("SUMMARY");
    lines.push(
      "No steal samples in this period yet. Steal is recorded from Panelavo v0.1.339",
      hourly ? "on; hourly rows appear after each finished hour." : "on, once a minute.",
    );
    return { text: `${lines.join("\n")}\n`, csv: csvFor([], hourly) };
  }

  const values = rows.map((row) => row.steal).sort((a, b) => a - b);
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const top = rows.reduce((best, row) => ((row.peak ?? row.steal) > (best.peak ?? best.steal) ? row : best));
  const span = rows.at(-1)!.t - rows[0].t;
  const expected = Math.round(span / step) + 1;
  const missing = gaps(rows, step);
  const missingRows = Math.max(0, expected - rows.length);
  const levels = [...new Set([5, 10, 20, threshold])].sort((a, b) => a - b);

  section("SUMMARY");
  field(`${hourly ? "Hours" : "Samples"} recorded`, `${rows.length} of ${expected} expected${missingRows ? ` (${missingRows} missing, see GAPS)` : ""}`);
  field("Average steal", pct(average));
  field("Median steal", pct(percentile(values, 50)));
  field("95th percentile", pct(percentile(values, 95)));
  field(
    hourly ? "Highest minute" : "Highest",
    `${pct(top.peak ?? top.steal)} ${hourly ? "in the hour from" : "at"} ${utc(top.t)} UTC`,
  );
  for (const level of levels) {
    const count = rows.filter((row) => row.steal >= level).length;
    field(
      `At or above ${level}%`,
      `${duration(count * step)} (${pct((count / rows.length) * 100)} of ${hourly ? "hours, by hourly average" : "samples"})`,
    );
  }
  field("Own CPU % average", `${pct(rows.reduce((sum, row) => sum + row.own, 0) / rows.length)} (this server's own use, steal excluded)`);

  const above = periods(rows, threshold, step);
  section(`PERIODS AT OR ABOVE ${threshold}% STEAL (the alert threshold${hourly ? ", by hourly average" : ""})`);
  if (!above.length) lines.push("None.");
  else
    lines.push(
      table(
        ["Start (UTC)", "End (UTC)", "Duration", "Average", "Peak"],
        above.map((period) => [utc(period.start), utc(period.end), duration(period.end - period.start), pct(period.average), pct(period.peak)]),
        [16, 16, 10, 8, 8],
        2,
      ),
    );

  section("GAPS (no samples: the panel was stopped or restarting)");
  if (!missing.length) lines.push("None.");
  else for (const gap of missing) lines.push(`${utc(gap.from)} UTC to ${utc(gap.to)} UTC (${duration(gap.to - gap.from)})`);

  section(hourly ? "HOURLY DATA" : "SAMPLES");
  lines.push(
    hourly
      ? table(
          ["Hour from (UTC)", "Steal avg", "Steal peak min", "Own CPU avg"],
          rows.map((row) => [utc(row.t), pct(row.steal), row.peak === undefined ? "n/a" : pct(row.peak), pct(row.own)]),
          [16, 10, 15, 12],
        )
      : table(
          ["Time (UTC)", "Steal", "Own CPU"],
          rows.map((row) => [utc(row.t), pct(row.steal), pct(row.own)]),
          [16, 8, 8],
        ),
  );
  if (hourly && rows.some((row) => row.peak === undefined))
    lines.push("", "n/a: hours recorded before Panelavo v0.1.340 kept only the average.");

  return { text: `${lines.join("\n")}\n`, csv: csvFor(rows, hourly) };
}

function csvFor(rows: Row[], hourly: boolean) {
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  const fixed = (value: number) => round(value).toFixed(1);
  const header = hourly
    ? "hour_start_utc,steal_avg_percent,steal_peak_minute_percent,own_cpu_avg_percent"
    : "time_utc,steal_percent,own_cpu_percent";
  const body = rows.map((row) =>
    hourly
      ? `${iso(row.t)},${fixed(row.steal)},${row.peak === undefined ? "" : fixed(row.peak)},${fixed(row.own)}`
      : `${iso(row.t)},${fixed(row.steal)},${fixed(row.own)}`,
  );
  return `${[header, ...body].join("\r\n")}\r\n`;
}

async function virtualization() {
  const read = (path: string) => readFile(path, "utf8").then((text) => text.trim(), () => "");
  const [vendor, product, cpuinfo] = await Promise.all([
    read("/sys/class/dmi/id/sys_vendor"),
    read("/sys/class/dmi/id/product_name"),
    read("/proc/cpuinfo"),
  ]);
  const hypervisor = /^flags\s*:.*\bhypervisor\b/m.test(cpuinfo);
  const platform = [vendor, product].filter(Boolean).join(" / ");
  if (!platform && !hypervisor) return "";
  return `${platform || "unknown platform"}${hypervisor ? " (virtual machine: CPU reports the hypervisor flag)" : ""}`;
}

/** The facts that identify this server to its provider, read in the panel process. */
export async function stealReportServer(): Promise<StealReportServer> {
  const [facts, platform] = await Promise.all([localServerFacts(), virtualization()]);
  return {
    hostname: facts.hostname,
    ipv4: facts.ip ? [facts.ip] : [],
    ipv6: publicIpv6Addresses(),
    virtualization: platform,
    vcpus: facts.cpuCores,
    cpuModel: facts.cpuModel === "unknown" ? "" : facts.cpuModel,
    os: facts.os,
    kernel: facts.kernel,
  };
}

/** `cpu-steal-<host>-24h-20261217-0410.txt` */
export function stealReportFilename(hostname: string, range: StealReportRange, now: number, extension: "txt" | "csv") {
  const host = hostname.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "server";
  const stamp = new Date(now).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  return `cpu-steal-${host}-${range === "day" ? "24h" : "30d"}-${stamp}.${extension}`;
}
