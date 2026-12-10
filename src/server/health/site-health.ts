import { canWriteSites, type PanelActor } from "@/server/auth/site-access";
import { getAllBackupSchedules } from "@/server/backups/schedule";
import { latestSiteJobs } from "@/server/jobs/background-jobs";
import { getMonitoringSettings } from "@/server/monitoring/store";
import { listManagedSites } from "@/server/sites/site-service";
import type { SiteSection } from "@/lib/site-sections";

export type HealthIssue = {
  domain: string;
  /** The name people know the website by: its first custom domain. */
  site: string;
  severity: "critical" | "warning";
  title: string;
  detail?: string;
  at?: string;
  /** The workspace section where the problem is fixed. */
  section: SiteSection;
};

export type HealthSummary = {
  sites: number;
  monitored: number;
  down: number;
  issues: HealthIssue[];
};

const DAY_MS = 86_400_000;

function earliest(...dates: (string | null | undefined)[]) {
  return dates
    .filter((at): at is string => !!at && !Number.isNaN(Date.parse(at)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}
const FAILED = new Set(["failed", "timed-out"]);
const UNFINISHED = new Set(["interrupted", "unknown"]);

/**
 * What needs attention across the websites this user can open: websites that
 * are down, certificates that expire soon, failed deployments and failed
 * scheduled backups. Everything but the (cached) site list comes from local
 * state. Backups and failure messages are shown only to users who can change
 * websites, as on the website pages.
 */
export async function getHealthSummary(
  actor: PanelActor,
  now = Date.now(),
): Promise<HealthSummary> {
  const writer = canWriteSites(actor.user);
  const [sites, schedules, jobs, settings] = await Promise.all([
    listManagedSites(actor),
    writer ? getAllBackupSchedules() : Promise.resolve(undefined),
    latestSiteJobs(),
    getMonitoringSettings(),
  ]);
  const issues: HealthIssue[] = [];
  let monitored = 0;
  let down = 0;
  for (const site of sites) {
    const key = site.domain.toLowerCase();
    const report = (issue: Omit<HealthIssue, "domain" | "site">) =>
      issues.push({
        domain: site.domain,
        site: site.meta?.aliases?.[0] || site.domain,
        ...issue,
      });

    const uptime = site.uptime;
    if (uptime?.lastCheckAt) monitored += 1;
    if (uptime?.status === "down") {
      down += 1;
      report({
        severity: "critical",
        title: "Website is down",
        detail:
          uptime.message ||
          (uptime.statusCode ? `HTTP ${uptime.statusCode}` : undefined),
        at: uptime.lastCheckAt,
        section: "settings",
      });
    }
    // CloudPanel's record of the installed certificate covers every website;
    // an uptime check adds the certificate visitors are actually served.
    const expiry = earliest(site.certificate?.expiresAt, uptime?.sslExpiresAt);
    if (expiry) {
      const days = Math.floor((Date.parse(expiry) - now) / DAY_MS);
      if (days < 0)
        report({
          severity: "critical",
          title: "TLS certificate has expired",
          at: expiry,
          section: "certificates",
        });
      else if (days < settings.sslDays)
        report({
          severity: "warning",
          title: `TLS certificate expires in ${days} day${days === 1 ? "" : "s"}`,
          at: expiry,
          section: "certificates",
        });
    }

    const job = jobs.get(`${site.id}:${key}`);
    if (job && (FAILED.has(job.status) || UNFINISHED.has(job.status)))
      report({
        severity: FAILED.has(job.status) ? "critical" : "warning",
        title: FAILED.has(job.status)
          ? "Last deployment failed"
          : "Last deployment did not finish",
        detail: writer ? job.error : undefined,
        at: job.finishedAt ?? job.createdAt,
        section: "actions",
      });

    const schedule = schedules?.[key];
    if (
      schedule?.enabled &&
      (schedule.lastOutcome === "failed" || schedule.lastOutcome === "retrying")
    )
      report({
        severity: schedule.lastOutcome === "failed" ? "critical" : "warning",
        title:
          schedule.lastOutcome === "failed"
            ? "Scheduled backup failed"
            : "Scheduled backup is retrying",
        detail: schedule.lastMessage,
        at: schedule.lastRunAt,
        section: "backups",
      });
  }
  issues.sort((a, b) =>
    a.severity === b.severity
      ? (b.at ?? "").localeCompare(a.at ?? "")
      : a.severity === "critical"
        ? -1
        : 1,
  );
  return { sites: sites.length, monitored, down, issues };
}
