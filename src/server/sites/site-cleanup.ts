import { removeOffsiteDestination } from "@/server/backups/offsite";
import { removeBackupSchedule } from "@/server/backups/schedule";
import { setDeployHooks } from "@/server/deploy/hooks";
import { removeStoredDeploymentSettings } from "@/server/deploy/settings-store";
import { removeUptime } from "@/server/monitoring/store";
import { removeUptimeHistory } from "@/server/monitoring/uptime-history";
import { forgetSiteMoves } from "@/server/moves/store";
import { removeSiteLabel } from "@/server/sites/site-labels";
import { removeSiteMeta } from "@/server/sites/site-meta";
import { removeSiteRootOverride } from "@/server/sites/site-root-overlay";
import { removeSiteTypeOverride } from "@/server/sites/site-type-overlay";

const siteState: [string, (domain: string) => Promise<unknown>][] = [
  ["reserved site id", removeSiteMeta],
  ["application root", removeSiteRootOverride],
  ["site type", removeSiteTypeOverride],
  ["label", removeSiteLabel],
  ["deploy hooks", (domain) => setDeployHooks(domain, [])],
  ["deployment settings", removeStoredDeploymentSettings],
  ["backup schedule", removeBackupSchedule],
  ["off-site backup destination", removeOffsiteDestination],
  ["uptime check", removeUptime],
  ["uptime history", removeUptimeHistory],
  ["move to another server", forgetSiteMoves],
];

/**
 * Forgets what Panelavo stored about a website once CloudPanel has deleted
 * it, so a later site with the same domain starts clean. Best-effort: the
 * site itself is already gone, so a failure is logged, not thrown.
 */
export async function forgetDeletedSite(domain: string) {
  await Promise.all(
    siteState.map(([name, forget]) =>
      forget(domain).catch((error: unknown) =>
        console.error(
          `Could not clear the ${name} of deleted site ${domain}:`,
          error,
        ),
      ),
    ),
  );
}
