import { withActivity } from "@/server/activity/site-activity";
import {
  deleteOffsiteBackup,
  getOffsiteDestination,
  listOffsiteBackups,
  offsiteDestinationSchema,
  removeOffsiteDestination,
  restoreOffsiteBackup,
  saveOffsiteDestination,
  uploadOffsiteBackup,
} from "@/server/backups/offsite";
import {
  backupScheduleSchema,
  getBackupSchedule,
  saveBackupSchedule,
} from "@/server/backups/schedule";
import {
  deployHooksSchema,
  getDeployHooks,
  setDeployHooks,
} from "@/server/deploy/hooks";
import {
  getUptime,
  saveUptime,
  uptimeConfigSchema,
} from "@/server/monitoring/store";
import type { PanelActor } from "@/server/auth/site-access";
import {
  accessibleSiteForActor,
  writableSiteForActor,
} from "@/server/auth/site-access";
import { manageSiteSectionForActor } from "@/server/sites/site-section-service";
import { assertDiskGrowthAllowed } from "@/server/system/storage-hygiene";

export async function getSiteUptimeForActor(actor: PanelActor, domain: string) {
  await accessibleSiteForActor(actor, domain);
  return getUptime(domain);
}

async function saveSiteUptimeForActorNow(
  actor: PanelActor,
  domain: string,
  input: unknown,
) {
  await writableSiteForActor(actor, domain);
  return saveUptime(domain, uptimeConfigSchema.parse(input));
}

export async function getSiteDeployHooksForActor(
  actor: PanelActor,
  domain: string,
) {
  await writableSiteForActor(actor, domain);
  return getDeployHooks(domain);
}

async function saveSiteDeployHooksForActorNow(
  actor: PanelActor,
  domain: string,
  input: unknown,
) {
  const { client } = await writableSiteForActor(actor, domain);
  const hooks = deployHooksSchema.parse(input);
  if (hooks.length)
    await client.manageSiteSection(actor.cloudPanel, domain, "actions", {
      action: "validate-deployment",
      deployOperations: hooks,
    });
  return setDeployHooks(domain, hooks);
}

export async function getSiteBackupAutomationForActor(
  actor: PanelActor,
  domain: string,
) {
  await writableSiteForActor(actor, domain);
  const [schedule, destination, offsiteBackups] = await Promise.all([
    getBackupSchedule(domain),
    getOffsiteDestination(domain),
    listOffsiteBackups(domain).catch(() => []),
  ]);
  return { schedule, destination, offsiteBackups };
}

async function saveSiteBackupScheduleForActorNow(
  actor: PanelActor,
  domain: string,
  input: unknown,
) {
  await writableSiteForActor(actor, domain);
  return saveBackupSchedule(domain, backupScheduleSchema.parse(input));
}

async function saveSiteOffsiteDestinationForActorNow(
  actor: PanelActor,
  domain: string,
  input: unknown,
) {
  await writableSiteForActor(actor, domain);
  const destination = await saveOffsiteDestination(
    domain,
    offsiteDestinationSchema.parse(input),
  );
  return { destination, offsiteBackups: await listOffsiteBackups(domain) };
}

async function removeSiteOffsiteDestinationForActorNow(
  actor: PanelActor,
  domain: string,
) {
  await writableSiteForActor(actor, domain);
  await removeOffsiteDestination(domain);
  return { deleted: true };
}

async function manageSiteOffsiteBackupForActorNow(
  actor: PanelActor,
  domain: string,
  action: "upload" | "restore" | "delete",
  id: string,
) {
  await writableSiteForActor(actor, domain);
  if (action === "upload" || action === "restore")
    await assertDiskGrowthAllowed();
  if (action === "upload") await uploadOffsiteBackup(domain, id);
  if (action === "delete") await deleteOffsiteBackup(domain, id);
  if (action === "restore") {
    await restoreOffsiteBackup(domain, id);
    await manageSiteSectionForActor(actor, domain, "backups", {
      action: "restore",
      id,
      scope: "all",
    });
  }
  return { offsiteBackups: await listOffsiteBackups(domain) };
}

// Recorded in the activity log for every surface (browser, API, AI).
export function saveSiteUptimeForActor(actor: PanelActor, domain: string, input: unknown) {
  return withActivity(actor, domain, { kind: "websites", action: "uptime.save", summary: "Changed the uptime check" }, () => saveSiteUptimeForActorNow(actor, domain, input));
}

export function saveSiteDeployHooksForActor(actor: PanelActor, domain: string, input: unknown) {
  return withActivity(actor, domain, { kind: "deploy", action: "deploy-hooks.save", summary: "Changed the after-pull steps" }, () => saveSiteDeployHooksForActorNow(actor, domain, input));
}

export function saveSiteBackupScheduleForActor(actor: PanelActor, domain: string, input: unknown) {
  return withActivity(actor, domain, { kind: "backups", action: "backups.schedule", summary: "Changed the backup schedule" }, () => saveSiteBackupScheduleForActorNow(actor, domain, input));
}

export function saveSiteOffsiteDestinationForActor(actor: PanelActor, domain: string, input: unknown) {
  return withActivity(actor, domain, { kind: "backups", action: "backups.offsite-save", summary: "Changed the off-site backup destination" }, () => saveSiteOffsiteDestinationForActorNow(actor, domain, input));
}

export function removeSiteOffsiteDestinationForActor(actor: PanelActor, domain: string) {
  return withActivity(actor, domain, { kind: "backups", action: "backups.offsite-remove", summary: "Removed the off-site backup destination" }, () => removeSiteOffsiteDestinationForActorNow(actor, domain));
}

export function manageSiteOffsiteBackupForActor(actor: PanelActor, domain: string, action: "upload" | "restore" | "delete", id: string) {
  return withActivity(actor, domain, { kind: "backups", action: `backups.offsite-${action}`, summary: `${{ upload: "Copied backup", restore: "Restored off-site backup", delete: "Deleted off-site backup" }[action]} ${id.slice(0, 64)}${action === "upload" ? " off-site" : ""}` }, () => manageSiteOffsiteBackupForActorNow(actor, domain, action, id));
}
