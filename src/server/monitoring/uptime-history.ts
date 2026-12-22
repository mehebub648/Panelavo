import { jsonStore } from "@/server/storage/json-store";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// Hourly buckets for the last two days and daily buckets for ninety keep the
// file small however often websites are checked.
const KEEP_HOURS = 48;
const KEEP_DAYS = 90;

/** The checks in one hour or day: count, successes, and their total time. */
type Bucket = { t: number; n: number; up: number; ms: number };
type SiteHistory = { hours: Bucket[]; days: Bucket[] };
type Store = { sites: Record<string, SiteHistory> };

function buckets(value: unknown): Bucket[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Bucket =>
      !!item &&
      typeof item === "object" &&
      ["t", "n", "up", "ms"].every((key) =>
        Number.isFinite((item as Record<string, unknown>)[key]),
      ),
  );
}

const store = jsonStore<Store>(
  "uptime-history.json",
  () => ({ sites: {} }),
  (value) => {
    const sites = (value as { sites?: unknown } | null)?.sites;
    if (!sites || typeof sites !== "object") return { sites: {} };
    return {
      sites: Object.fromEntries(
        Object.entries(sites).map(([domain, history]) => [
          domain,
          {
            hours: buckets((history as Partial<SiteHistory>)?.hours),
            days: buckets((history as Partial<SiteHistory>)?.days),
          },
        ]),
      ),
    };
  },
);

export type UptimeCheck = {
  domain: string;
  at: number;
  up: boolean;
  /** Time to the response headers, for successful checks. */
  ms?: number;
};

function add(list: Bucket[], size: number, keep: number, check: UptimeCheck) {
  const t = Math.floor(check.at / size) * size;
  let bucket = list.findLast((item) => item.t === t);
  if (!bucket) {
    bucket = { t, n: 0, up: 0, ms: 0 };
    list.push(bucket);
    list.sort((a, b) => a.t - b.t);
  }
  bucket.n += 1;
  if (check.up) {
    bucket.up += 1;
    bucket.ms += Math.max(0, Math.round(check.ms ?? 0));
  }
  if (list.length > keep) list.splice(0, list.length - keep);
}

/** Adds one monitoring pass's results in a single write. */
export async function recordUptimeChecks(checks: UptimeCheck[]) {
  if (!checks.length) return;
  await store.mutate((state) => {
    for (const check of checks) {
      const history = (state.sites[check.domain.toLowerCase()] ??= {
        hours: [],
        days: [],
      });
      add(history.hours, HOUR_MS, KEEP_HOURS, check);
      add(history.days, DAY_MS, KEEP_DAYS, check);
    }
  });
}

/** The stored checks of one website, to take along when it moves to another server. */
export async function getUptimeHistory(domain: string) {
  return (await store.load()).sites[domain.toLowerCase()];
}

/** Replaces the checks of one website with those of another server. */
export async function importUptimeHistory(domain: string, value: unknown) {
  const history = value as Partial<SiteHistory> | null;
  const recent = (list: unknown, keep: number) =>
    buckets(list)
      .map(({ t, n, up, ms }) => ({ t, n, up, ms }))
      .filter(
        (item) =>
          item.n >= 0 && item.up >= 0 && item.up <= item.n && item.ms >= 0,
      )
      .sort((a, b) => a.t - b.t)
      .slice(-keep);
  await store.mutate((state) => {
    state.sites[domain.toLowerCase()] = {
      hours: recent(history?.hours, KEEP_HOURS),
      days: recent(history?.days, KEEP_DAYS),
    };
  });
}

export async function removeUptimeHistory(domain: string) {
  await store.mutate((state) => {
    delete state.sites[domain.toLowerCase()];
  });
}

export type UptimeStats = {
  /** Percent of successful checks in the last 24 hours, if any ran. */
  day?: number;
  /** The same over the last 30 days. */
  month?: number;
  /** Average response time of the last 24 hours' successful checks. */
  responseMs?: number;
  /**
   * The last 24 hours, oldest first: each hour's share of successful checks,
   * or null when nothing was checked.
   */
  hours: (number | null)[];
};

function percent(list: Bucket[]) {
  const checks = list.reduce((sum, item) => sum + item.n, 0);
  if (!checks) return undefined;
  return (list.reduce((sum, item) => sum + item.up, 0) / checks) * 100;
}

export async function getUptimeStats(
  domain: string,
  now = Date.now(),
): Promise<UptimeStats> {
  const history = (await store.load()).sites[domain.toLowerCase()];
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const hours = (history?.hours ?? []).filter(
    (item) => item.t > hour - 24 * HOUR_MS && item.t <= hour,
  );
  const days = (history?.days ?? []).filter(
    (item) => item.t > day - 30 * DAY_MS && item.t <= day,
  );
  const successes = hours.reduce((sum, item) => sum + item.up, 0);
  return {
    day: percent(hours),
    month: percent(days),
    responseMs: successes
      ? Math.round(hours.reduce((sum, item) => sum + item.ms, 0) / successes)
      : undefined,
    hours: Array.from({ length: 24 }, (_, index) => {
      const bucket = hours.find(
        (item) => item.t === hour - (23 - index) * HOUR_MS,
      );
      return bucket?.n ? bucket.up / bucket.n : null;
    }),
  };
}
