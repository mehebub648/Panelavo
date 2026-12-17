import { jsonStore } from "@/server/storage/json-store";

// This server's own uptime record: the panel notes that it is running every
// five minutes, and joins notes into periods. A gap longer than two beats is
// downtime (server off, panel stopped). Panelavo Cloud reads the summary when
// it syncs, so it never has to ping the server from a page view.
export const HEARTBEAT_MS = 5 * 60_000;
const GAP_MS = 2 * HEARTBEAT_MS + 60_000;
const KEEP_MS = 90 * 86_400_000;
const MAX_PERIODS = 500;

type Period = { from: number; to: number };
type Store = { periods: Period[] };

const store = jsonStore<Store>(
  "panel-uptime.json",
  () => ({ periods: [] }),
  (value) => {
    const periods = (value as { periods?: unknown } | null)?.periods;
    return {
      periods: Array.isArray(periods)
        ? periods.filter(
            (item): item is Period =>
              !!item &&
              Number.isFinite(item.from) &&
              Number.isFinite(item.to) &&
              item.to >= item.from,
          )
        : [],
    };
  },
);

/** Adds one "still running" note at `now`. */
export function addHeartbeat(periods: Period[], now: number) {
  const last = periods.at(-1);
  if (last && now >= last.to && now - last.to <= GAP_MS) last.to = now;
  else if (!last || now > last.to) periods.push({ from: now, to: now });
  const oldest = now - KEEP_MS;
  const kept = periods.filter((item) => item.to >= oldest).slice(-MAX_PERIODS);
  periods.splice(0, periods.length, ...kept);
}

export async function recordPanelHeartbeat(now = Date.now()) {
  await store.mutate((value) => addHeartbeat(value.periods, now));
}

export type PanelUptime = {
  /** When this server's current run began (ms since epoch). */
  upSince: number | null;
  /** The first note kept: percentages only cover time since then. */
  recordedSince: number | null;
  /** Percent of each window the panel was running, or null before any record. */
  percent: { day: number | null; week: number | null; month: number | null };
  /** The latest periods of downtime, newest first. */
  outages: { from: number; to: number }[];
};

/** Summarizes the record as seen by the running panel at `now`. */
export function summarizeUptime(input: Period[], now: number): PanelUptime {
  const periods = input.map((item) => ({ ...item }));
  const last = periods.at(-1);
  // This code runs inside the panel, so the panel is up right now.
  if (last && now - last.to <= GAP_MS) last.to = Math.max(last.to, now);
  else periods.push({ from: now, to: now });
  const first = periods[0]!.from;
  const percent = (windowMs: number) => {
    const start = Math.max(now - windowMs, first);
    const total = now - start;
    if (total <= 0) return null;
    const up = periods.reduce(
      (sum, item) =>
        sum + Math.max(0, Math.min(item.to, now) - Math.max(item.from, start)),
      0,
    );
    return Math.round((up / total) * 100_000) / 1000;
  };
  const outages = periods
    .slice(1)
    .map((item, index) => ({ from: periods[index]!.to, to: item.from }))
    .reverse()
    .slice(0, 10);
  return {
    upSince: periods.at(-1)!.from,
    recordedSince: first,
    percent: {
      day: percent(86_400_000),
      week: percent(7 * 86_400_000),
      month: percent(30 * 86_400_000),
    },
    outages,
  };
}

export async function getPanelUptime(now = Date.now()) {
  return summarizeUptime((await store.load()).periods, now);
}

const state = (globalThis as {
  __panelUptimeRecorder?: { timer?: NodeJS.Timeout };
}).__panelUptimeRecorder ??= {};

export function ensurePanelUptimeRecorder() {
  if (state.timer) return;
  const beat = () => void recordPanelHeartbeat().catch(() => undefined);
  state.timer = setInterval(beat, HEARTBEAT_MS);
  state.timer.unref?.();
  beat();
}
