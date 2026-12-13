import { jsonStore } from "@/server/storage/json-store";

export const schedulerDefinitions = {
  backups: {
    label: "Scheduled backups",
    intervalMs: 60_000,
    runningTimeoutMs: 35 * 60_000,
  },
  monitoring: { label: "Website monitoring", intervalMs: 60_000 },
  "database-gateway": { label: "Database gateway", intervalMs: 5 * 60_000 },
  "storage-hygiene": { label: "Storage protection", intervalMs: 15 * 60_000 },
} as const;

export type SchedulerName = keyof typeof schedulerDefinitions;
type SchedulerRecord = {
  intervalMs: number;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  runningSince?: string;
};
type Store = { schedulers: Partial<Record<SchedulerName, SchedulerRecord>> };

const names = Object.keys(schedulerDefinitions) as SchedulerName[];
const store = jsonStore<Store>(
  "scheduler-progress.json",
  () => ({ schedulers: {} }),
  (value) => {
    const source =
      value && typeof value === "object"
        ? (value as { schedulers?: unknown }).schedulers
        : undefined;
    const records: Store["schedulers"] = {};
    if (!source || typeof source !== "object") return { schedulers: records };
    for (const name of names) {
      const candidate = (source as Record<string, unknown>)[name];
      if (!candidate || typeof candidate !== "object") continue;
      const item = candidate as Record<string, unknown>;
      records[name] = {
        intervalMs:
          typeof item.intervalMs === "number" && item.intervalMs > 0
            ? item.intervalMs
            : schedulerDefinitions[name].intervalMs,
        ...(typeof item.lastAttemptAt === "string"
          ? { lastAttemptAt: item.lastAttemptAt }
          : {}),
        ...(typeof item.lastSuccessAt === "string"
          ? { lastSuccessAt: item.lastSuccessAt }
          : {}),
        ...(typeof item.lastFailureAt === "string"
          ? { lastFailureAt: item.lastFailureAt }
          : {}),
        ...(typeof item.runningSince === "string"
          ? { runningSince: item.runningSince }
          : {}),
      };
    }
    return { schedulers: records };
  },
);

// The minute schedulers used to rewrite this file twice a minute. Progress is
// read in this process, so it lives in memory (shared by both Next.js module
// copies) and reaches disk only when it matters after a restart: a failure, a
// recovery from one, a new scheduler, or a refresh older than FLUSH_MS. Running
// state stays in memory only. A restart therefore starts at most FLUSH_MS behind,
// and every scheduler runs a cycle as soon as it starts.
const FLUSH_MS = 4 * 60_000;
type Memory = {
  records?: Store["schedulers"];
  loading?: Promise<Store["schedulers"]>;
  persistedAt: Partial<Record<SchedulerName, number>>;
};
const memory = ((
  globalThis as typeof globalThis & { __panelSchedulerProgress?: Memory }
).__panelSchedulerProgress ??= { persistedAt: {} });

async function records() {
  if (memory.records) return memory.records;
  memory.loading ??= store
    .load()
    .then((value) => value.schedulers)
    .catch(() => ({}));
  memory.records ??= await memory.loading;
  return memory.records;
}

function failing(record: SchedulerRecord | undefined) {
  if (!record?.lastFailureAt) return false;
  return (
    !record.lastSuccessAt ||
    Date.parse(record.lastFailureAt) > Date.parse(record.lastSuccessAt)
  );
}

async function mutate(
  name: SchedulerName,
  change: (record: SchedulerRecord) => void,
  options: { persist: boolean },
) {
  const current = await records();
  const before = current[name];
  const record: SchedulerRecord = before
    ? { ...before }
    : { intervalMs: schedulerDefinitions[name].intervalMs };
  change(record);
  current[name] = record;
  if (!options.persist) return;
  const now = Date.now();
  const due =
    !before ||
    failing(before) !== failing(record) ||
    now - (memory.persistedAt[name] ?? 0) >= FLUSH_MS;
  if (!due) return;
  memory.persistedAt[name] = now;
  const { runningSince: _running, ...saved } = record;
  void _running;
  await store.mutate((value) => {
    value.schedulers[name] = saved;
  });
}

async function recordAttempt(name: SchedulerName, now: Date) {
  await mutate(
    name,
    (record) => {
      record.intervalMs = schedulerDefinitions[name].intervalMs;
      record.lastAttemptAt = now.toISOString();
      record.runningSince = now.toISOString();
    },
    { persist: false },
  );
}

/**
 * An outcome's time, kept strictly after the opposite outcome's: the failing
 * state compares the two, and a failure in the same millisecond as the last
 * success would otherwise read as healthy and skip its immediate save.
 */
function after(other: string | undefined, now: Date) {
  const previous = Date.parse(other ?? "");
  return new Date(
    Number.isFinite(previous) && previous >= now.getTime()
      ? previous + 1
      : now.getTime(),
  ).toISOString();
}

async function recordSuccess(name: SchedulerName, now: Date) {
  await mutate(
    name,
    (record) => {
      record.lastSuccessAt = after(record.lastFailureAt, now);
      delete record.runningSince;
    },
    { persist: true },
  );
}

async function recordFailure(name: SchedulerName, now: Date) {
  await mutate(
    name,
    (record) => {
      record.lastFailureAt = after(record.lastSuccessAt, now);
      delete record.runningSince;
    },
    { persist: true },
  );
}

export async function trackSchedulerCycle<T>(
  name: SchedulerName,
  work: () => Promise<T>,
): Promise<T> {
  await recordAttempt(name, new Date()).catch(() => undefined);
  try {
    const result = await work();
    await recordSuccess(name, new Date()).catch(() => undefined);
    return result;
  } catch (error) {
    await recordFailure(name, new Date()).catch(() => undefined);
    throw error;
  }
}

export type SchedulerProgress = {
  name: SchedulerName;
  label: string;
  status: "healthy" | "running" | "failed" | "stale" | "pending";
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  message: string;
};

export async function getSchedulerProgress(
  now = new Date(),
): Promise<SchedulerProgress[]> {
  const current = await records();
  return names.map((name) => {
    const definition = schedulerDefinitions[name];
    const record = current[name];
    if (!record)
      return {
        name,
        label: definition.label,
        status: "pending",
        message: "No completed cycle has been recorded yet.",
      };
    const staleAfterMs = Math.max(definition.intervalMs * 3, 5 * 60_000);
    const runningTimeoutMs =
      "runningTimeoutMs" in definition
        ? definition.runningTimeoutMs
        : staleAfterMs;
    const successAt = Date.parse(record.lastSuccessAt ?? "");
    const failureAt = Date.parse(record.lastFailureAt ?? "");
    const runningAt = Date.parse(record.runningSince ?? "");
    const shared = {
      name,
      label: definition.label,
      ...(record.lastAttemptAt ? { lastAttemptAt: record.lastAttemptAt } : {}),
      ...(record.lastSuccessAt ? { lastSuccessAt: record.lastSuccessAt } : {}),
      ...(record.lastFailureAt ? { lastFailureAt: record.lastFailureAt } : {}),
    };
    if (Number.isFinite(runningAt)) {
      if (now.getTime() - runningAt <= runningTimeoutMs)
        return {
          ...shared,
          status: "running",
          message: "A scheduler cycle is running.",
        };
      return {
        ...shared,
        status: "stale",
        message: "The last scheduler cycle did not finish in time.",
      };
    }
    if (
      Number.isFinite(failureAt) &&
      (!Number.isFinite(successAt) || failureAt > successAt)
    )
      return {
        ...shared,
        status: "failed",
        message: "The latest scheduler cycle failed.",
      };
    if (!Number.isFinite(successAt))
      return {
        ...shared,
        status: "pending",
        message: "No successful cycle has been recorded yet.",
      };
    if (now.getTime() - successAt > staleAfterMs)
      return {
        ...shared,
        status: "stale",
        message: "Scheduler progress is older than expected.",
      };
    return {
      ...shared,
      status: "healthy",
      message: "Scheduler progress is current.",
    };
  });
}
