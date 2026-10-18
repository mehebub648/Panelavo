import { runScheduledBackup } from "@/server/cloudpanel/live-client";
import { audit } from "@/server/security/log";
import { getSiteRootOverride } from "@/server/sites/site-root-overlay";
import {
  claimDueBackupSchedules,
  completeBackupSchedule,
  recordBackupScheduleSnapshot,
  retryBackupSchedule,
} from "./schedule";
import { getOffsiteDestination, uploadOffsiteBackup } from "./offsite";
import { sendNotification } from "@/server/notifications/send";
import { assertDiskGrowthAllowed } from "@/server/system/storage-hygiene";
import { trackSchedulerCycle } from "@/server/health/scheduler-progress";

const INTERVAL_MS = 60_000;
type SchedulerState = { timer?: NodeJS.Timeout; running: boolean };
const globals = globalThis as typeof globalThis & {
  __panelBackupScheduler?: SchedulerState;
};
const state = (globals.__panelBackupScheduler ??= { running: false });

export async function runBackupScheduler(now = new Date()) {
  if (state.running) return;
  state.running = true;
  try {
    await trackSchedulerCycle("backups", async () => {
      for (const {
        domain,
        schedule,
        slot,
        leaseToken,
      } of await claimDueBackupSchedules(now)) {
        try {
          await assertDiskGrowthAllowed();
          let backupId = schedule.pendingBackupId;
          if (!backupId) {
            const result = await runScheduledBackup({
              domain,
              applicationRootDirectory: await getSiteRootOverride(domain),
              retention: schedule.retention,
              slot,
            });
            if (result.skipped) {
              const retry = await retryBackupSchedule(
                domain,
                slot,
                leaseToken,
                "Another site operation held the lock.",
                now,
              );
              if (retry.terminal)
                void sendNotification({
                  title: `Backup failed for ${domain}`,
                  message:
                    "Another site operation held the lock for every scheduled attempt.",
                  severity: "critical",
                  event: "backups.failed",
                  site: domain,
                });
              void audit("backups.scheduled", "failure", {
                site: domain,
                reason: "operation-busy",
              });
              continue;
            }
            if (!result.backupId)
              throw new Error(
                "The scheduled backup did not return its snapshot id.",
              );
            backupId = result.backupId;
            if (
              !(await recordBackupScheduleSnapshot(
                domain,
                slot,
                leaseToken,
                backupId,
              ))
            )
              throw new Error(
                "The scheduled backup state changed before its snapshot could be recorded.",
              );
          }

          const destination = await getOffsiteDestination(domain);
          if (destination?.enabled)
            await uploadOffsiteBackup(domain, backupId);
          await completeBackupSchedule(
            domain,
            slot,
            leaseToken,
            backupId,
          );
          void audit("backups.scheduled", "success", { site: domain });
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "The scheduled backup failed.";
          const retry = await retryBackupSchedule(
            domain,
            slot,
            leaseToken,
            message,
            now,
          );
          void audit("backups.scheduled", "failure", { site: domain });
          if (retry.terminal)
            void sendNotification({
              title: `Backup failed for ${domain}`,
              message,
              severity: "critical",
              event: "backups.failed",
              site: domain,
            });
        }
      }
    });
  } finally {
    state.running = false;
  }
}

export function ensureBackupScheduler() {
  if (state.timer) return;
  state.timer = setInterval(
    () => void runBackupScheduler().catch(() => undefined),
    INTERVAL_MS,
  );
  state.timer.unref?.();
  void runBackupScheduler().catch(() => undefined);
}
