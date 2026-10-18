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
  fleet: { label: "Connected servers", intervalMs: 60_000 },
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

let mutationQueue: Promise<unknown> = Promise.resolve();

function mutate(
  name: SchedulerName,
  change: (record: SchedulerRecord) => void,
) {
  const operation = mutationQueue.then(async () => {
    const value = await store.load();
    const record = (value.schedulers[name] ??= {
      intervalMs: schedulerDefinitions[name].intervalMs,
    });
    change(record);
    await store.save(value);
  });
  mutationQueue = operation.catch(() => undefined);
  return operation;
}

async function recordAttempt(name: SchedulerName, now: Date) {
  await mutate(name, (record) => {
    record.intervalMs = schedulerDefinitions[name].intervalMs;
    record.lastAttemptAt = now.toISOString();
    record.runningSince = now.toISOString();
  });
}

async function recordSuccess(name: SchedulerName, now: Date) {
  await mutate(name, (record) => {
    record.lastSuccessAt = now.toISOString();
    delete record.runningSince;
  });
}

async function recordFailure(name: SchedulerName, now: Date) {
  await mutate(name, (record) => {
    record.lastFailureAt = now.toISOString();
    delete record.runningSince;
  });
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
  const records = (await store.load()).schedulers;
  return names.map((name) => {
    const definition = schedulerDefinitions[name];
    const record = records[name];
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
