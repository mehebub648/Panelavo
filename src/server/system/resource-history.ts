import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ResourceHistoryPoint } from "@/types/cloudpanel";
import { evaluateResourceAlerts } from "@/server/monitoring/resource-alerts";

// In-process resource sampler: one point per minute (CPU / memory / disk
// percentages, plus CPU steal: time the hypervisor gave this VM's vCPUs to
// other guests, and the load averages), kept for 24 hours and mirrored to disk so history survives
// panel restarts. Each complete hour is also kept as an average for 30 days,
// in its own file. Reading /proc and statfs needs no privileges, so this runs
// inside the Next.js server rather than the root bridge.
const SAMPLE_INTERVAL_MS = 60_000;
const MAX_POINTS = 1_440;
const PERSIST_EVERY = 5;
const HOUR_MS = 3_600_000;
const MAX_HOURLY = 30 * 24;

const dataDirectory = () => process.env.PANEL_DATA_DIR || join(process.cwd(), ".data");
const historyFile = () => join(dataDirectory(), "resource-history.json");
const hourlyFile = () => join(dataDirectory(), "resource-history-hourly.json");

type SamplerState = {
  points: ResourceHistoryPoint[];
  hourly: ResourceHistoryPoint[];
  timer?: NodeJS.Timeout;
  // `steal` is missing on counters an older module copy primed.
  lastCpu?: { total: number; idle: number; steal?: number };
  sinceLastPersist: number;
  loaded: boolean;
};

const globalState = globalThis as typeof globalThis & {
  __panelResourceHistory?: SamplerState;
};
const state = (globalState.__panelResourceHistory ??= {
  points: [],
  hourly: [],
  sinceLastPersist: 0,
  loaded: false,
});
// A sampler started by an older module copy has no hourly list yet.
state.hourly ??= [];

/**
 * Adds the average of every complete hour the minute samples cover that is
 * not stored yet, keeping the newest 30 days. The current hour waits until it
 * is over.
 */
export function rollUpHours(
  points: ResourceHistoryPoint[],
  hourly: ResourceHistoryPoint[],
  now: number,
) {
  const current = Math.floor(now / HOUR_MS) * HOUR_MS;
  const first = points.length ? Math.floor(points[0].t / HOUR_MS) * HOUR_MS : current;
  const stored = hourly.at(-1)?.t;
  const next = [...hourly];
  for (let hour = stored === undefined ? first : Math.max(stored + HOUR_MS, first); hour < current; hour += HOUR_MS) {
    const inHour = points.filter((point) => point.t >= hour && point.t < hour + HOUR_MS);
    if (!inHour.length) continue;
    const average = (values: number[]) =>
      Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10;
    const steal = inHour.flatMap((point) => (point.steal === undefined ? [] : [point.steal]));
    const loads = inHour.filter((point) => point.load1 !== undefined);
    const load = (key: "load1" | "load5" | "load15") =>
      Math.round((loads.reduce((sum, point) => sum + (point[key] ?? 0), 0) / loads.length) * 100) / 100;
    next.push({
      t: hour,
      cpu: average(inHour.map((point) => point.cpu)),
      mem: average(inHour.map((point) => point.mem)),
      disk: average(inHour.map((point) => point.disk)),
      ...(steal.length ? { steal: average(steal), stealMax: Math.max(...steal) } : {}),
      ...(loads.length ? { load1: load("load1"), load5: load("load5"), load15: load("load15") } : {}),
    });
  }
  return next.length > MAX_HOURLY ? next.slice(-MAX_HOURLY) : next;
}

function validPoints(value: unknown, cutoff: number) {
  return Array.isArray(value)
    ? (value as ResourceHistoryPoint[]).filter((point) => point && typeof point.t === "number" && point.t > cutoff)
    : [];
}

/** Rolls up finished hours; writes the hourly file only when one was added. */
async function updateHourly(now: number) {
  const hourly = rollUpHours(state.points, state.hourly, now);
  if (hourly.at(-1)?.t === state.hourly.at(-1)?.t) return;
  state.hourly = hourly;
  await writeJson(hourlyFile(), hourly);
}

async function loadPersisted() {
  if (state.loaded) return;
  state.loaded = true;
  try {
    const parsed: unknown = JSON.parse(await readFile(historyFile(), "utf8"));
    if (!state.points.length)
      state.points = validPoints(parsed, Date.now() - MAX_POINTS * SAMPLE_INTERVAL_MS);
  } catch {
    // No history yet.
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(hourlyFile(), "utf8"));
    if (!state.hourly.length)
      state.hourly = validPoints(parsed, Date.now() - MAX_HOURLY * HOUR_MS);
  } catch {
    // No hourly history yet.
  }
  // The first load after an update fills the hours the minute samples cover.
  await updateHourly(Date.now());
}

async function writeJson(path: string, value: unknown) {
  try {
    await mkdir(dataDirectory(), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await rename(tmp, path);
  } catch {
    // Best effort; the in-memory buffer remains authoritative.
  }
}

async function persist() {
  await writeJson(historyFile(), state.points);
}

/** Aggregate jiffies from the first `/proc/stat` line; steal is its eighth field. */
export function parseCpuLine(stat: string): { total: number; idle: number; steal: number } | null {
  const match = /^cpu\s+(.+)$/m.exec(stat);
  if (!match) return null;
  const parts = match[1].trim().split(/\s+/).map(Number);
  const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
  return { total: parts.reduce((sum, value) => sum + value, 0), idle, steal: parts[7] ?? 0 };
}

/** Busy and steal percentages between two readings, or null without a full interval. */
export function cpuPercentages(
  previous: { total: number; idle: number; steal?: number } | undefined,
  current: { total: number; idle: number; steal: number },
) {
  if (!previous || current.total <= previous.total) return null;
  const total = current.total - previous.total;
  const percent = (value: number) => Math.round(Math.max(0, Math.min(100, (value / total) * 100)) * 10) / 10;
  return {
    cpu: percent(total - (current.idle - previous.idle)),
    steal: previous.steal === undefined ? undefined : percent(current.steal - previous.steal),
  };
}

/** The 1, 5 and 15 minute load averages from `/proc/loadavg`, or null. */
export function parseLoadavg(text: string): { load1: number; load5: number; load15: number } | null {
  const [load1, load5, load15] = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (![load1, load5, load15].every((value) => Number.isFinite(value) && value >= 0)) return null;
  return { load1, load5, load15 };
}

async function readCpu() {
  try {
    return parseCpuLine(await readFile("/proc/stat", "utf8"));
  } catch {
    return null;
  }
}

async function sample() {
  try {
    const point: ResourceHistoryPoint = { t: Date.now(), cpu: 0, mem: 0, disk: 0 };
    const cpu = await readCpu();
    const usage = cpu && cpuPercentages(state.lastCpu, cpu);
    if (usage) {
      point.cpu = usage.cpu;
      if (usage.steal !== undefined) point.steal = usage.steal;
    }
    if (cpu) state.lastCpu = cpu;
    try {
      const load = parseLoadavg(await readFile("/proc/loadavg", "utf8"));
      if (load) Object.assign(point, load);
    } catch {}
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const total = Number(/^MemTotal:\s+(\d+)/m.exec(meminfo)?.[1] ?? 0);
      const available = Number(/^MemAvailable:\s+(\d+)/m.exec(meminfo)?.[1] ?? 0);
      if (total > 0) point.mem = Math.round(((total - available) / total) * 1000) / 10;
    } catch {}
    try {
      const fs = await statfs("/");
      const total = fs.blocks * fs.bsize;
      const free = fs.bavail * fs.bsize;
      if (total > 0) point.disk = Math.round(((total - free) / total) * 1000) / 10;
    } catch {}
    state.points.push(point);
    void evaluateResourceAlerts(point).catch(() => undefined);
    if (state.points.length > MAX_POINTS) state.points.splice(0, state.points.length - MAX_POINTS);
    await updateHourly(point.t);
    if (++state.sinceLastPersist >= PERSIST_EVERY) {
      state.sinceLastPersist = 0;
      await persist();
    }
  } catch {
    // Never let sampling take the server down.
  }
}

export async function ensureResourceSampler() {
  await loadPersisted();
  if (state.timer) return;
  state.timer = setInterval(() => void sample(), SAMPLE_INTERVAL_MS);
  state.timer.unref?.();
  // Prime the CPU counters immediately so the first minute produces a point.
  void sample();
}

export async function getResourceHistory(): Promise<ResourceHistoryPoint[]> {
  await ensureResourceSampler();
  return state.points;
}

/** Hourly averages for the last 30 days, oldest first. */
export async function getHourlyResourceHistory(): Promise<ResourceHistoryPoint[]> {
  await ensureResourceSampler();
  return state.hourly;
}
