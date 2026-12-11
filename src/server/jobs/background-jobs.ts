import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import {
  getDurableOperationStatus,
  type BridgeResult,
  type DurableOperationStatus,
} from "@/server/cloudpanel/live-client";
import {
  redactDeploymentOutput,
  type DeploymentProgress,
} from "@/lib/deployment";
import { jsonStore } from "@/server/storage/json-store";

const JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_OWNER_JOBS = 100;
const MAX_LOG_ENTRIES = 100;
const MAX_LOG_LENGTH = 2_000;
const MAX_RESULT_BYTES = 64 * 1024;
const JOB_HARD_STOP_GRACE_MS = 30_000;

export type McpJobStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed-out"
  | "interrupted"
  | "unknown";

type McpJobLog = {
  at: string;
  message: string;
};

type McpJobRecord = {
  id: string;
  ownerUserId: string;
  credentialId: string;
  domain: string;
  kind: string;
  access?: "site";
  siteId?: string;
  idempotencyKey?: string;
  requestDigest?: string;
  durableOperation?: boolean;
  progress?: DeploymentProgress[];
  actorName?: string;
  cancellable?: boolean;
  status: McpJobStatus;
  timeoutSeconds: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  cancelRequestedAt?: string;
  error?: string;
  result?: unknown;
  logs: McpJobLog[];
};

type McpJobStore = { jobs: McpJobRecord[] };

export type McpJob = Omit<McpJobRecord, "ownerUserId" | "credentialId"> & {
  cancellable: boolean;
};

export type JobWork = (helpers: {
  operationId: string;
  signal: AbortSignal;
  progress: (event: DeploymentProgress) => Promise<void>;
  log: (message: string) => Promise<void>;
}) => Promise<unknown>;

const store = jsonStore<McpJobStore>(
  "mcp-jobs.json",
  () => ({ jobs: [] }),
  (value) => {
    if (!value || typeof value !== "object") return { jobs: [] };
    const jobs = (value as { jobs?: unknown }).jobs;
    return { jobs: Array.isArray(jobs) ? jobs : [] } as McpJobStore;
  },
  true,
);

const runtimes = new Map<string, AbortController>();
// Job transactions load and save themselves and flush buffered events first,
// so they share this queue instead of store.mutate. Every write to the jobs
// store goes through it.
let mutationQueue: Promise<unknown> = Promise.resolve();
let initializedFor: string | undefined;

function dataDirectory() {
  return process.env.PANEL_DATA_DIR || join(process.cwd(), ".data");
}

// Log lines and progress events from running work are buffered briefly and
// written together instead of rewriting mcp-jobs.json once per event. Every
// queued store operation writes the buffer first, so reads, cancellation and
// the final job state always include earlier events. A crash can lose at most
// the last JOB_EVENT_FLUSH_MS of events of a job that is then interrupted.
export const JOB_EVENT_FLUSH_MS = 250;
type PendingEvents = {
  logs: McpJobRecord["logs"];
  progress: { at: string; event: DeploymentProgress }[];
};
const pendingEvents = new Map<string, PendingEvents>();
let flushTimer: NodeJS.Timeout | undefined;

function progressKey(event: DeploymentProgress) {
  return `${event.type}:${event.index ?? 0}`;
}

function bufferEvent(id: string, add: (pending: PendingEvents) => void) {
  let pending = pendingEvents.get(id);
  if (!pending) {
    pending = { logs: [], progress: [] };
    pendingEvents.set(id, pending);
  }
  add(pending);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    void mutate(async () => undefined).catch(() => undefined);
  }, JOB_EVENT_FLUSH_MS);
  flushTimer.unref?.();
}

/** Moves every buffered event into `state`; returns whether a job changed. */
function applyPendingEvents(state: McpJobStore) {
  let changed = false;
  for (const [id, pending] of pendingEvents) {
    const job = state.jobs.find((candidate) => candidate.id === id);
    if (!job) continue;
    if (pending.logs.length) {
      job.logs = [
        ...(Array.isArray(job.logs) ? job.logs : []),
        ...pending.logs,
      ].slice(-MAX_LOG_ENTRIES);
      job.updatedAt = pending.logs[pending.logs.length - 1].at;
      changed = true;
    }
    // Progress reported after a job settled is ignored, as before.
    if (pending.progress.length && isActive(job.status)) {
      for (const { at, event } of pending.progress) {
        const key = progressKey(event);
        job.progress = [
          ...(job.progress ?? []).filter((item) => progressKey(item) !== key),
          event,
        ].slice(-32);
        job.updatedAt = at;
      }
      changed = true;
    }
  }
  pendingEvents.clear();
  return changed;
}

async function flushPendingEvents() {
  if (!pendingEvents.size) return;
  try {
    const state = await store.load();
    if (applyPendingEvents(state)) await store.save(state);
  } catch {
    // The queued operation still runs; it reports its own store failure.
  }
}

function mutate<T>(work: () => Promise<T>): Promise<T> {
  const run = () => flushPendingEvents().then(work);
  const operation = mutationQueue.then(run, run);
  mutationQueue = operation.catch(() => undefined);
  return operation;
}

function actorCredential(actor: PanelActor) {
  if (actor.authentication !== "mcp" || !actor.credentialId)
    throw new AppError(
      "FORBIDDEN",
      "Background jobs require an authenticated MCP connection.",
      403,
    );
  return actor.credentialId;
}

function publicJob(job: McpJobRecord): McpJob {
  const value = {
    ...job,
    cancellable: job.cancellable !== false,
  } as Partial<McpJobRecord> & { cancellable: boolean };
  delete value.ownerUserId;
  delete value.credentialId;
  delete value.idempotencyKey;
  delete value.requestDigest;
  delete value.durableOperation;
  return value as McpJob;
}

function isActive(status: McpJobStatus) {
  return ["queued", "running", "cancelling"].includes(status);
}

function isUnresolved(status: McpJobStatus) {
  return isActive(status) || status === "unknown" || status === "interrupted";
}

// An unresolved job blocks new work on its website while it could still be
// running. Once its own timeout plus a grace period has passed, no Panelavo
// process can still own it, so it stays in history as unresolved but stops
// blocking (the bridge's per-site lock still guards real overlap).
const UNRESOLVED_GRACE_MS = 15 * 60_000;

function blocksNewWork(job: McpJobRecord, now = Date.now()) {
  if (isActive(job.status)) return true;
  if (job.status !== "unknown" && job.status !== "interrupted") return false;
  const started = Date.parse(job.startedAt ?? job.createdAt);
  if (!Number.isFinite(started)) return true;
  return now < started + job.timeoutSeconds * 1000 + UNRESOLVED_GRACE_MS;
}

function matchingJob(state: McpJobStore, actor: PanelActor, id: string) {
  const credentialId = actorCredential(actor);
  const job = state.jobs.find(
    (candidate) =>
      candidate.access !== "site" &&
      candidate.id === id &&
      candidate.ownerUserId === String(actor.user.id) &&
      candidate.credentialId === credentialId,
  );
  if (!job)
    throw new AppError("SITE_NOT_FOUND", "Background job not found.", 404);
  return job;
}

/** Drops expired and excess finished jobs; returns whether anything was removed. */
function trimState(state: McpJobStore) {
  const before = state.jobs.length;
  const cutoff = Date.now() - JOB_TTL_MS;
  state.jobs = state.jobs.filter(
    (job) =>
      blocksNewWork(job) || new Date(job.updatedAt).getTime() >= cutoff,
  );
  const counts = new Map<string, number>();
  state.jobs = [...state.jobs]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter((job) => {
      const count = counts.get(job.ownerUserId) ?? 0;
      if (count >= MAX_OWNER_JOBS && !blocksNewWork(job)) return false;
      counts.set(job.ownerUserId, count + 1);
      return true;
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return state.jobs.length !== before;
}

async function initialize() {
  const directory = dataDirectory();
  if (initializedFor === directory) return;
  await mutate(async () => {
    if (initializedFor === directory) return;
    const state = await store.load();
    const now = new Date().toISOString();
    let changed = false;
    for (const job of state.jobs) {
      if (
        job.status !== "interrupted" &&
        (!isActive(job.status) || job.durableOperation)
      )
        continue;
      job.status = "unknown";
      job.updatedAt = now;
      delete job.finishedAt;
      job.error =
        "The Panelavo process restarted before this legacy job finished, so its outcome is unknown.";
      job.logs = [
        ...(Array.isArray(job.logs) ? job.logs : []),
        { at: now, message: job.error },
      ].slice(-MAX_LOG_ENTRIES);
      changed = true;
    }
    trimState(state);
    if (changed) await store.save(state);
    initializedFor = directory;
  });
}

function reconciliationError(status: DurableOperationStatus["status"]) {
  return status === "missing"
    ? "The privileged server has no durable record for this operation, so its outcome is unknown."
    : "The privileged server could not prove whether this operation finished, so its outcome is unknown.";
}

async function applyReconciliation(
  id: string,
  status: DurableOperationStatus | undefined,
) {
  if (status?.status === "completed") {
    const result = status.result as BridgeResult;
    const value = result.data;
    const failure = result.ok
      ? executionFailure(value)
      : redactDeploymentOutput(
          result.message || "The privileged server operation failed.",
        );
    await finishJob(id, {
      status: failure ? "failed" : "succeeded",
      result: value,
      error: failure,
      onlyIfUnresolved: true,
      log: failure
        ? `Recovered the completed server operation after restart: ${failure}`
        : "Recovered the completed server operation after restart.",
    });
    return;
  }
  await mutate(async () => {
    const state = await store.load();
    const job = state.jobs.find((candidate) => candidate.id === id);
    if (!job || !job.durableOperation || runtimes.has(id)) return;
    const now = new Date().toISOString();
    if (status?.status === "running") {
      if (job.status === "running" && !job.error && !job.finishedAt) return;
      job.status = "running";
      job.updatedAt = now;
      delete job.finishedAt;
      delete job.error;
    } else {
      const error = reconciliationError(status?.status ?? "unknown");
      // An unchanged verdict is not new activity: rewriting it on every poll
      // would keep the job from ever expiring.
      if (job.status === "unknown" && job.error === error && !job.finishedAt)
        return;
      job.status = "unknown";
      job.updatedAt = now;
      delete job.finishedAt;
      job.error = error;
    }
    await store.save(state);
  });
}

async function reconcileDurableJobs(filter?: {
  domain?: string;
  id?: string;
  siteId?: string;
}) {
  const candidates = await mutate(async () => {
    const state = await store.load();
    return state.jobs
      .filter(
        (job) =>
          job.durableOperation === true &&
          blocksNewWork(job) &&
          !runtimes.has(job.id) &&
          (!filter?.domain || job.domain === filter.domain) &&
          (!filter?.id || job.id === filter.id) &&
          (!filter?.siteId || job.siteId === filter.siteId),
      )
      .map((job) => ({
        id: job.id,
        actorName: job.actorName,
        domain: job.domain,
        siteId: job.siteId,
      }));
  });
  for (const job of candidates) {
    let status: DurableOperationStatus | undefined;
    try {
      if (job.actorName)
        status = await getDurableOperationStatus({
          username: job.actorName,
          domain: job.domain,
          operationId: job.id,
          expectedSiteId: job.siteId,
        });
    } catch {
      // A failed status read cannot safely make the operation retryable.
    }
    await applyReconciliation(job.id, status);
  }
}

async function appendLog(id: string, message: string) {
  const entry = {
    at: new Date().toISOString(),
    message: redactDeploymentOutput(message.trim()).slice(0, MAX_LOG_LENGTH),
  };
  bufferEvent(id, (pending) => {
    pending.logs = [...pending.logs, entry].slice(-MAX_LOG_ENTRIES);
  });
}

export function boundedResult(value: unknown): unknown {
  function bounded(limit: number) {
    let nodes = 0;
    function visit(item: unknown, depth = 0): unknown {
      if (depth > 12 || ++nodes > 2_000) return { truncated: true };
      if (typeof item === "string") {
        const text = redactDeploymentOutput(item);
        if (text.length <= limit) return text;
        const half = Math.floor(limit / 2);
        return `${text.slice(0, half)}\n[Output truncated]\n${text.slice(-half)}`;
      }
      if (Array.isArray(item))
        return [
          ...item.slice(0, 60).map((entry) => visit(entry, depth + 1)),
          ...(item.length > 60 ? [{ truncated: true }] : []),
        ];
      if (item && typeof item === "object") {
        const entries = Object.entries(item);
        return Object.fromEntries([
          ...entries
            .slice(0, 60)
            .map(([key, entry]) => [
              key.slice(0, 200),
              visit(entry, depth + 1),
            ]),
          ...(entries.length > 60 ? [["truncated", true]] : []),
        ]);
      }
      return item;
    }
    return visit(value);
  }
  // Reduce all long fields together so earlier command output cannot consume
  // the space needed for the failed step and its final diagnostic lines.
  for (let limit = 8_000; limit >= 125; limit = Math.floor(limit / 2)) {
    const result = bounded(limit);
    if (Buffer.byteLength(JSON.stringify(result) ?? "null") <= MAX_RESULT_BYTES)
      return result;
  }
  return {
    truncated: true,
    message:
      "Result exceeded the storage limit. Review the saved step progress.",
  };
}

export function executionFailure(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const data = value as Record<string, unknown>;
  for (const key of ["run", "deployment"]) {
    const run = data[key];
    if (!run || typeof run !== "object" || Array.isArray(run)) continue;
    const result = run as {
      exitCode?: number;
      timedOut?: boolean;
      steps?: { exitCode?: number; timedOut?: boolean; label?: string }[];
    };
    const failed = result.steps?.find(
      (step) =>
        step.timedOut ||
        (typeof step.exitCode === "number" && step.exitCode !== 0),
    );
    if (result.timedOut || failed?.timedOut)
      return "The server operation timed out. Review its output before retrying.";
    if (
      failed ||
      (typeof result.exitCode === "number" && result.exitCode !== 0)
    )
      return failed?.label
        ? `${failed.label} failed. Review the step output before retrying.`
        : `The server operation exited with code ${result.exitCode}.`;
  }
}

async function appendProgress(id: string, event: DeploymentProgress) {
  const entry = {
    at: new Date().toISOString(),
    event: boundedResult(event) as DeploymentProgress,
  };
  const key = progressKey(event);
  bufferEvent(id, (pending) => {
    pending.progress = [
      ...pending.progress.filter((item) => progressKey(item.event) !== key),
      entry,
    ].slice(-32);
  });
}

async function finishJob(
  id: string,
  update: Pick<McpJobRecord, "status"> & {
    result?: unknown;
    error?: string;
    log: string;
    onlyIfUnresolved?: boolean;
  },
) {
  await mutate(async () => {
    const state = await store.load();
    const job = state.jobs.find((candidate) => candidate.id === id);
    if (!job) return;
    if (update.onlyIfUnresolved && !isUnresolved(job.status)) return;
    const now = new Date().toISOString();
    job.status = update.status;
    job.updatedAt = now;
    job.finishedAt = now;
    job.error = update.error;
    if (update.status !== "succeeded")
      job.progress = job.progress?.map((event) =>
        event.status === "running"
          ? { ...event, status: "failed", output: update.error || event.output }
          : event,
      );
    job.result = boundedResult(update.result);
    job.logs = [
      ...(Array.isArray(job.logs) ? job.logs : []),
      { at: now, message: update.log.slice(0, MAX_LOG_LENGTH) },
    ].slice(-MAX_LOG_ENTRIES);
    trimState(state);
    await store.save(state);
  });
}

async function executeJob(
  record: McpJobRecord,
  controller: AbortController,
  work: JobWork,
) {
  let timedOut = false;
  let rejectDeadline: (error: AppError) => void = () => undefined;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  deadline.catch(() => undefined);
  let hardStop: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    // Work that ignores the abort signal must not leave the job "running"
    // forever: settle it as timed out after a short grace period.
    hardStop = setTimeout(
      () =>
        rejectDeadline(
          new AppError(
            "REQUEST_TIMEOUT",
            "The job exceeded its configured timeout.",
            504,
          ),
        ),
      JOB_HARD_STOP_GRACE_MS,
    );
  }, record.timeoutSeconds * 1000);
  try {
    await mutate(async () => {
      const state = await store.load();
      const job = state.jobs.find((candidate) => candidate.id === record.id);
      if (!job)
        throw new AppError("SITE_NOT_FOUND", "Background job not found.", 404);
      const now = new Date().toISOString();
      job.status = controller.signal.aborted ? "cancelling" : "running";
      job.startedAt = now;
      job.updatedAt = now;
      job.logs.push({ at: now, message: `Started ${job.kind}.` });
      await store.save(state);
    });
    if (controller.signal.aborted)
      throw new AppError(
        "REQUEST_CANCELLED",
        "The operation was cancelled.",
        409,
      );
    const value = await Promise.race([
      work({
        operationId: record.id,
        signal: controller.signal,
        log: (message) => appendLog(record.id, message),
        progress: (event) => appendProgress(record.id, event),
      }),
      deadline,
    ]);
    if (controller.signal.aborted)
      throw new AppError(
        "REQUEST_CANCELLED",
        "The operation was cancelled.",
        409,
      );
    const failure = executionFailure(value);
    if (failure) {
      await finishJob(record.id, {
        status: "failed",
        result: value,
        error: failure,
        log: `${record.kind} failed: ${failure}`,
      });
      return;
    }
    await finishJob(record.id, {
      status: "succeeded",
      result: value,
      log: `${record.kind} finished successfully.`,
    });
  } catch (error) {
    const cancelled = controller.signal.aborted;
    const message =
      error instanceof AppError
        ? error.message
        : "The background operation failed unexpectedly.";
    await finishJob(record.id, {
      status: timedOut ? "timed-out" : cancelled ? "cancelled" : "failed",
      error: timedOut ? "The job exceeded its configured timeout." : message,
      log: timedOut
        ? `${record.kind} timed out and its server process was stopped.`
        : cancelled
          ? `${record.kind} was cancelled and its server process was stopped.`
          : `${record.kind} failed: ${message}`,
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(hardStop);
    runtimes.delete(record.id);
  }
}

export async function startBackgroundJob(
  actor: PanelActor,
  input: {
    domain: string;
    kind: string;
    timeoutSeconds: number;
    cancellable?: boolean;
    access?: "site";
    siteId?: string;
    idempotencyKey?: string;
    request?: unknown;
    durableOperation?: boolean;
  },
  work: JobWork,
) {
  await initialize();
  const domain = input.domain.toLowerCase();
  await reconcileDurableJobs({ domain });
  const credentialId =
    input.access === "site"
      ? (actor.credentialId ?? "")
      : actorCredential(actor);
  const requestDigest = createHash("sha256")
    .update(JSON.stringify(input.request ?? {}))
    .digest("hex");
  let duplicate = false;
  const timeoutSeconds = Math.min(1_800, Math.max(30, input.timeoutSeconds));
  const record = await mutate(async () => {
    const state = await store.load();
    trimState(state);
    if (input.idempotencyKey) {
      const previous = state.jobs.find(
        (job) =>
          job.access === "site" &&
          job.siteId === input.siteId &&
          job.ownerUserId === String(actor.user.id) &&
          job.idempotencyKey === input.idempotencyKey,
      );
      if (previous) {
        if (previous.requestDigest !== requestDigest)
          throw new AppError(
            "INVALID_REQUEST",
            "This idempotency key was already used for a different deployment.",
            409,
          );
        duplicate = true;
        return previous;
      }
    }
    const collision = state.jobs.find(
      (job) => job.domain === domain && blocksNewWork(job),
    );
    if (collision)
      throw new AppError(
        "OPERATION_BUSY",
        "A background job is already running for this website.",
        409,
      );
    const now = new Date().toISOString();
    const job: McpJobRecord = {
      id: randomUUID(),
      ownerUserId: String(actor.user.id),
      credentialId,
      access: input.access,
      siteId: input.siteId,
      idempotencyKey: input.idempotencyKey,
      requestDigest,
      durableOperation: input.durableOperation,
      actorName: actor.user.username,
      domain,
      kind: input.kind.slice(0, 100),
      cancellable: input.cancellable !== false,
      status: "queued",
      timeoutSeconds,
      createdAt: now,
      updatedAt: now,
      logs: [{ at: now, message: `${input.kind} queued.` }],
    };
    state.jobs.push(job);
    await store.save(state);
    return job;
  });
  if (duplicate) return publicJob(record);
  const controller = new AbortController();
  runtimes.set(record.id, controller);
  queueMicrotask(() => void executeJob(record, controller, work));
  return publicJob(record);
}

export async function getMcpJob(actor: PanelActor, id: string) {
  await initialize();
  await reconcileDurableJobs({ id });
  return mutate(async () => {
    // Polling is read-only unless trimming removed expired jobs.
    const state = await store.load();
    const trimmed = trimState(state);
    const job = matchingJob(state, actor, id);
    if (trimmed) await store.save(state);
    return publicJob(job);
  });
}

export async function listMcpJobs(actor: PanelActor, domain?: string) {
  await initialize();
  await reconcileDurableJobs({ domain: domain?.toLowerCase() });
  const credentialId = actorCredential(actor);
  return mutate(async () => {
    const state = await store.load();
    const trimmed = trimState(state);
    const normalized = domain?.toLowerCase();
    const jobs = state.jobs
      .filter(
        (job) =>
          job.access !== "site" &&
          job.ownerUserId === String(actor.user.id) &&
          job.credentialId === credentialId &&
          (!normalized || job.domain === normalized),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50)
      .map(publicJob);
    if (trimmed) await store.save(state);
    return { jobs };
  });
}

export async function cancelMcpJob(actor: PanelActor, id: string) {
  await initialize();
  await reconcileDurableJobs({ id });
  const job = await mutate(async () => {
    const state = await store.load();
    const current = matchingJob(state, actor, id);
    if (!isActive(current.status)) return publicJob(current);
    if (current.durableOperation && !runtimes.has(id))
      throw new AppError(
        "INVALID_REQUEST",
        "This server operation cannot be cancelled safely after Panelavo restarted.",
        409,
      );
    if (current.cancellable === false)
      throw new AppError(
        "INVALID_REQUEST",
        "This consistency-critical job cannot be cancelled after it starts.",
        409,
      );
    const now = new Date().toISOString();
    current.status = "cancelling";
    current.cancelRequestedAt = now;
    current.updatedAt = now;
    current.logs = [
      ...current.logs,
      { at: now, message: "Cancellation requested." },
    ].slice(-MAX_LOG_ENTRIES);
    await store.save(state);
    return publicJob(current);
  });
  runtimes.get(id)?.abort();
  return job;
}

export type LatestSiteJob = Pick<
  McpJob,
  "kind" | "status" | "createdAt" | "finishedAt" | "error"
>;

/**
 * The newest deployment of every website, keyed by `<siteId>:<domain>`, for
 * health summaries. A plain read: unlike listSiteJobs it neither reconciles
 * durable jobs nor trims history. Callers must check site access per entry.
 */
export async function latestSiteJobs(): Promise<Map<string, LatestSiteJob>> {
  await initialize();
  const latest = new Map<string, LatestSiteJob>();
  for (const job of (await store.load()).jobs) {
    if (job.access !== "site" || !job.siteId) continue;
    const key = `${job.siteId}:${job.domain.toLowerCase()}`;
    const current = latest.get(key);
    if (current && current.createdAt >= job.createdAt) continue;
    const { kind, status, createdAt, finishedAt, error } = job;
    latest.set(key, { kind, status, createdAt, finishedAt, error });
  }
  return latest;
}

// Callers must check current site-write access before using site-shared results.
export async function listSiteJobs(siteId: string, domain: string) {
  await initialize();
  await reconcileDurableJobs({ siteId, domain: domain.toLowerCase() });
  return mutate(async () => {
    const state = await store.load();
    trimState(state);
    return state.jobs
      .filter(
        (job) =>
          job.access === "site" &&
          job.siteId === siteId &&
          job.domain === domain.toLowerCase(),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50)
      .map(publicJob);
  });
}
