import { randomUUID } from "node:crypto";
import { z } from "zod";
import { jsonStore } from "@/server/storage/json-store";

export const backupScheduleSchema = z
  .object({
    enabled: z.boolean(),
    frequency: z.enum(["daily", "weekly"]),
    hour: z.number().int().min(0).max(23),
    weekday: z.number().int().min(0).max(6).optional(),
    retention: z.number().int().min(1).max(100),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.frequency === "weekly" && value.weekday === undefined)
      context.addIssue({
        code: "custom",
        path: ["weekday"],
        message: "Choose a weekday for a weekly backup.",
      });
  });

export type BackupScheduleInput = z.infer<typeof backupScheduleSchema>;
export type BackupScheduleOutcome =
  "success" | "failed" | "skipped" | "running" | "retrying";
export type BackupSchedule = BackupScheduleInput & {
  lastScheduledFor?: string;
  lastRunAt?: string;
  lastOutcome?: BackupScheduleOutcome;
  lastMessage?: string;
  lastBackupId?: string;
  pendingSlot?: string;
  attempts?: number;
  nextAttemptAt?: string;
  leaseExpiresAt?: string;
  leaseToken?: string;
  pendingBackupId?: string;
};

export type ClaimedBackupSchedule = {
  domain: string;
  schedule: BackupSchedule;
  slot: string;
  leaseToken: string;
};

type Store = { sites: Record<string, BackupSchedule> };
const store = jsonStore<Store>(
  "backup-schedules.json",
  () => ({ sites: {} }),
  (value) => {
    const parsed = value as Partial<Store>;
    return {
      sites:
        parsed?.sites && typeof parsed.sites === "object" ? parsed.sites : {},
    };
  },
  true,
);

export const defaultBackupSchedule: BackupScheduleInput = {
  enabled: false,
  frequency: "daily",
  hour: 2,
  retention: 10,
};

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5 * 60_000;
const LEASE_MS = 35 * 60_000;

export async function getBackupSchedule(
  domain: string,
): Promise<BackupSchedule> {
  const visible = {
    ...((await store.load()).sites[domain.toLowerCase()] ?? {}),
  };
  delete visible.pendingSlot;
  delete visible.attempts;
  delete visible.nextAttemptAt;
  delete visible.leaseExpiresAt;
  delete visible.leaseToken;
  delete visible.pendingBackupId;
  return {
    ...defaultBackupSchedule,
    ...visible,
  };
}

export async function saveBackupSchedule(
  domain: string,
  input: BackupScheduleInput,
): Promise<BackupSchedule> {
  return store.mutate(async (value) => {
    const key = domain.toLowerCase();
    const previous = value.sites[key];
    value.sites[key] = { ...previous, ...input };
    if (input.enabled && !previous?.enabled)
      value.sites[key].lastScheduledFor =
        scheduledSlot(value.sites[key], new Date()) ?? undefined;
    return value.sites[key];
  });
}

export async function removeBackupSchedule(domain: string) {
  return store.mutate(async (value) => {
    const key = domain.toLowerCase();
    if (!(key in value.sites)) return;
    delete value.sites[key];
  });
}

function slotDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function scheduledSlot(
  schedule: BackupSchedule,
  now: Date,
): string | null {
  if (!schedule.enabled) return null;
  const candidate = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      schedule.hour,
    ),
  );
  if (schedule.frequency === "daily") {
    if (candidate > now) candidate.setUTCDate(candidate.getUTCDate() - 1);
    return slotDate(candidate);
  }
  if (schedule.weekday === undefined) return null;
  candidate.setUTCDate(
    candidate.getUTCDate() -
      ((candidate.getUTCDay() - schedule.weekday + 7) % 7),
  );
  if (candidate > now) candidate.setUTCDate(candidate.getUTCDate() - 7);
  return `${slotDate(candidate)}-w${schedule.weekday}`;
}

function clearPending(schedule: BackupSchedule) {
  delete schedule.pendingSlot;
  delete schedule.attempts;
  delete schedule.nextAttemptAt;
  delete schedule.leaseExpiresAt;
  delete schedule.leaseToken;
  delete schedule.pendingBackupId;
}

/** Claims at most one persisted due job so later sites cannot be lost on restart. */
export async function claimDueBackupSchedules(
  now = new Date(),
): Promise<ClaimedBackupSchedule[]> {
  return store.mutate(async (value) => {
    const nowMs = now.getTime();
    if (
      Object.values(value.sites).some(
        (schedule) =>
          schedule.enabled &&
          schedule.pendingSlot !== undefined &&
          schedule.leaseExpiresAt !== undefined &&
          Date.parse(schedule.leaseExpiresAt) > nowMs,
      )
    )
      return [];
    for (const [domain, schedule] of Object.entries(value.sites)) {
      const dueSlot = scheduledSlot(schedule, now);
      if (!dueSlot) continue;

      // If several windows passed while the panel was stopped, protect the newest one.
      if (schedule.pendingSlot !== dueSlot) {
        if (schedule.lastScheduledFor === dueSlot) continue;
        schedule.pendingSlot = dueSlot;
        schedule.attempts = 0;
        delete schedule.nextAttemptAt;
        delete schedule.leaseExpiresAt;
        delete schedule.leaseToken;
        delete schedule.pendingBackupId;
      }

      if (schedule.nextAttemptAt && Date.parse(schedule.nextAttemptAt) > nowMs)
        continue;

      const attempts = (schedule.attempts ?? 0) + 1;
      const leaseToken = randomUUID();
      schedule.attempts = attempts;
      schedule.leaseToken = leaseToken;
      schedule.leaseExpiresAt = new Date(nowMs + LEASE_MS).toISOString();
      schedule.lastRunAt = now.toISOString();
      schedule.lastOutcome = attempts === 1 ? "running" : "retrying";
      schedule.lastMessage = `Scheduled backup attempt ${attempts} of ${MAX_ATTEMPTS} is running.`;
      delete schedule.nextAttemptAt;
      return [
        {
          domain,
          slot: dueSlot,
          leaseToken,
          schedule: { ...schedule },
        },
      ];
    }
    return [];
  });
}

function matchesClaim(
  schedule: BackupSchedule,
  slot: string,
  leaseToken: string,
) {
  return schedule.pendingSlot === slot && schedule.leaseToken === leaseToken;
}

export async function completeBackupSchedule(
  domain: string,
  slot: string,
  leaseToken: string,
  backupId?: string,
) {
  return store.mutate(async (value) => {
    const current = value.sites[domain.toLowerCase()];
    if (!current || !matchesClaim(current, slot, leaseToken)) return false;
    current.lastScheduledFor = slot;
    current.lastOutcome = "success";
    delete current.lastMessage;
    if (backupId) current.lastBackupId = backupId;
    clearPending(current);
    return true;
  });
}

export async function recordBackupScheduleSnapshot(
  domain: string,
  slot: string,
  leaseToken: string,
  backupId: string,
) {
  return store.mutate(async (value) => {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(backupId)) return false;
    const current = value.sites[domain.toLowerCase()];
    if (!current || !matchesClaim(current, slot, leaseToken)) return false;
    current.pendingBackupId = backupId;
    current.lastBackupId = backupId;
    return true;
  });
}

export async function retryBackupSchedule(
  domain: string,
  slot: string,
  leaseToken: string,
  message: string,
  now = new Date(),
) {
  return store.mutate(async (value) => {
    const current = value.sites[domain.toLowerCase()];
    if (!current || !matchesClaim(current, slot, leaseToken))
      return { accepted: false, terminal: false };

    const attempts = current.attempts ?? 1;
    if (attempts >= MAX_ATTEMPTS) {
      current.lastScheduledFor = slot;
      current.lastOutcome = "failed";
      current.lastMessage =
        `Scheduled backup failed after ${attempts} attempts: ${message}`.slice(
          0,
          300,
        );
      clearPending(current);
      return { accepted: true, terminal: true };
    }

    const nextAttemptAt = new Date(
      now.getTime() + RETRY_DELAY_MS,
    ).toISOString();
    current.lastOutcome = "retrying";
    current.lastMessage =
      `Attempt ${attempts} of ${MAX_ATTEMPTS} failed: ${message} Retrying at ${nextAttemptAt}.`.slice(
        0,
        300,
      );
    current.nextAttemptAt = nextAttemptAt;
    delete current.leaseExpiresAt;
    delete current.leaseToken;
    return { accepted: true, terminal: false };
  });
}

/** Retained for callers that only need to update the displayed outcome. */
export async function recordBackupScheduleOutcome(
  domain: string,
  outcome: Pick<BackupSchedule, "lastOutcome" | "lastMessage" | "lastBackupId">,
) {
  return store.mutate(async (value) => {
    const current = value.sites[domain.toLowerCase()];
    if (!current) return;
    Object.assign(current, outcome);
  });
}
