import { canWriteSites, type PanelActor } from "@/server/auth/site-access";
import {
  getAllBackupSchedules,
  type BackupSchedule,
} from "@/server/backups/schedule";
import { AppError } from "@/server/cloudpanel/errors";
import {
  latestSiteJobs,
  type LatestSiteJob,
} from "@/server/jobs/background-jobs";
import { getMonitoringSettings } from "@/server/monitoring/store";
import {
  getUptimeStats,
  type UptimeStats,
} from "@/server/monitoring/uptime-history";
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

type ManagedSite = Awaited<ReturnType<typeof listManagedSites>>[number];

/** What the website list shows of an issue: the badge and where it leads. */
export type SiteIssueBadge = Pick<
  HealthIssue,
  "severity" | "title" | "section"
>;

/** One website's state, for its Overview page. */
export type SiteOverview = {
  site: ManagedSite;
  issues: HealthIssue[];
  /** The earlier of CloudPanel's record and the certificate visitors got. */
  certificateExpiresAt?: string;
  /** Uptime and response time from past checks. */
  uptimeStats: UptimeStats;
  /** The newest deployment; its error only for users who can change sites. */
  deployment?: LatestSiteJob;
  /** Only for users who can change websites. */
  backups?: Pick<
    BackupSchedule,
    | "enabled"
    | "frequency"
    | "hour"
    | "weekday"
    | "lastRunAt"
    | "lastOutcome"
    | "lastMessage"
  >;
  sslDays: number;
};

const DAY_MS = 86_400_000;
const FAILED = new Set(["failed", "timed-out"]);
const UNFINISHED = new Set(["interrupted", "unknown"]);

type HealthContext = {
  writer: boolean;
  schedules?: Record<string, BackupSchedule>;
  jobs: Map<string, LatestSiteJob>;
  sslDays: number;
  now: number;
};

async function healthContext(
  actor: PanelActor,
  now: number,
): Promise<HealthContext> {
  const writer = canWriteSites(actor.user);
  const [schedules, jobs, settings] = await Promise.all([
    writer ? getAllBackupSchedules() : Promise.resolve(undefined),
    latestSiteJobs(),
    getMonitoringSettings(),
  ]);
  return { writer, schedules, jobs, sslDays: settings.sslDays, now };
}

function earliest(...dates: (string | null | undefined)[]) {
  return dates
    .filter((at): at is string => !!at && !Number.isNaN(Date.parse(at)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

// CloudPanel's record of the installed certificate covers every website; an
// uptime check adds the certificate visitors are actually served.
function certificateExpiry(site: ManagedSite) {
  return earliest(site.certificate?.expiresAt, site.uptime?.sslExpiresAt);
}

function siteIssues(site: ManagedSite, context: HealthContext) {
  // Only a stopped copy is here; the website runs on another server.
  if (site.move) return [];
  const issues: HealthIssue[] = [];
  const key = site.domain.toLowerCase();
  const report = (issue: Omit<HealthIssue, "domain" | "site">) =>
    issues.push({
      domain: site.domain,
      site: site.meta?.aliases?.[0] || site.domain,
      ...issue,
    });

  const uptime = site.uptime;
  if (uptime?.status === "down")
    report({
      severity: "critical",
      title: "Website is down",
      detail:
        uptime.message ||
        (uptime.statusCode ? `HTTP ${uptime.statusCode}` : undefined),
      at: uptime.lastCheckAt,
      section: "settings",
    });

  const expiry = certificateExpiry(site);
  if (expiry) {
    const days = Math.floor((Date.parse(expiry) - context.now) / DAY_MS);
    if (days < 0)
      report({
        severity: "critical",
        title: "TLS certificate has expired",
        at: expiry,
        section: "certificates",
      });
    else if (days < context.sslDays)
      report({
        severity: "warning",
        title: `TLS certificate expires in ${days} day${days === 1 ? "" : "s"}`,
        at: expiry,
        section: "certificates",
      });
  }

  const job = context.jobs.get(`${site.id}:${key}`);
  if (job && (FAILED.has(job.status) || UNFINISHED.has(job.status)))
    report({
      severity: FAILED.has(job.status) ? "critical" : "warning",
      title: FAILED.has(job.status)
        ? "Last deployment failed"
        : "Last deployment did not finish",
      detail: context.writer ? job.error : undefined,
      at: job.finishedAt ?? job.createdAt,
      section: "actions",
    });

  const schedule = context.schedules?.[key];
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
  return issues;
}

function byUrgency(a: HealthIssue, b: HealthIssue) {
  if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1;
  return (b.at ?? "").localeCompare(a.at ?? "");
}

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
  const [sites, context] = await Promise.all([
    listManagedSites(actor),
    healthContext(actor, now),
  ]);
  return {
    sites: sites.length,
    monitored: sites.filter((site) => site.uptime?.lastCheckAt).length,
    down: sites.filter((site) => !site.move && site.uptime?.status === "down")
      .length,
    issues: sites.flatMap((site) => siteIssues(site, context)).sort(byUrgency),
  };
}

/**
 * The website list, each website with its open problems, most urgent first.
 * The same checks and access rules as the Dashboard.
 */
export async function listSitesWithHealth(actor: PanelActor, now = Date.now()) {
  const [sites, context] = await Promise.all([
    listManagedSites(actor),
    healthContext(actor, now),
  ]);
  return sites.map((site) => ({
    ...site,
    issues: siteIssues(site, context)
      .sort(byUrgency)
      .map(({ severity, title, section }): SiteIssueBadge => ({
        severity,
        title,
        section,
      })),
  }));
}

/** The same checks for one website, plus what its Overview shows. */
export async function getSiteOverview(
  actor: PanelActor,
  domain: string,
  now = Date.now(),
): Promise<SiteOverview> {
  const [sites, context, uptimeStats] = await Promise.all([
    listManagedSites(actor),
    healthContext(actor, now),
    getUptimeStats(domain, now),
  ]);
  const key = domain.toLowerCase();
  const site = sites.find(
    (candidate) => candidate.domain.toLowerCase() === key,
  );
  if (!site) throw new AppError("SITE_NOT_FOUND", "Website not found.", 404);
  const job = context.jobs.get(`${site.id}:${key}`);
  const schedule = context.schedules?.[key];
  return {
    site,
    issues: siteIssues(site, context).sort(byUrgency),
    certificateExpiresAt: certificateExpiry(site),
    uptimeStats,
    deployment: job && (context.writer ? job : { ...job, error: undefined }),
    backups: schedule && {
      enabled: schedule.enabled,
      frequency: schedule.frequency,
      hour: schedule.hour,
      weekday: schedule.weekday,
      lastRunAt: schedule.lastRunAt,
      lastOutcome: schedule.lastOutcome,
      lastMessage: schedule.lastMessage,
    },
    sslDays: context.sslDays,
  };
}
