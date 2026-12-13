import Link from "next/link";
import {
  Activity,
  Archive,
  BellRing,
  Info,
  Rocket,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { IssueList } from "@/components/dashboard/issue-list";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { formatRelative, SITE_TYPE_LABELS } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { SiteOverview as Overview } from "@/server/health/site-health";

const DAY_MS = 86_400_000;
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const CERTIFICATE_TYPES: Record<string, string> = {
  "lets-encrypt": "Let's Encrypt",
  imported: "Imported",
  "self-signed": "Self-signed",
};
const DEPLOYMENT_STATES: Record<string, [BadgeTone, string]> = {
  queued: ["info", "Queued"],
  running: ["info", "Running"],
  cancelling: ["info", "Stopping"],
  succeeded: ["success", "Succeeded"],
  failed: ["danger", "Failed"],
  "timed-out": ["danger", "Timed out"],
  cancelled: ["neutral", "Cancelled"],
  interrupted: ["warning", "Did not finish"],
  unknown: ["warning", "Did not finish"],
};
const BACKUP_OUTCOMES: Record<string, [BadgeTone, string]> = {
  success: ["success", "Last run succeeded"],
  failed: ["danger", "Last run failed"],
  retrying: ["warning", "Retrying"],
  running: ["info", "Running"],
  skipped: ["neutral", "Last run skipped"],
};
const dateFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeZone: "UTC",
});
const cardLink =
  "text-sm font-semibold text-panel-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500";

/** A website's landing page: how it is doing, and where to act on it. */
export function SiteOverview({
  overview,
  applicationRoot,
  canWrite,
  now,
}: {
  overview: Overview;
  applicationRoot?: string;
  canWrite: boolean;
  now: number;
}) {
  const { site, issues } = overview;
  const base = `/sites/${encodeURIComponent(site.domain)}`;
  // Project endpoints run nothing of their own: deployments and backups
  // belong to their parent website.
  const endpoint = Boolean(site.meta?.parent);
  const tiles = [
    <UptimeTile key="uptime" overview={overview} base={base} now={now} />,
    <CertificateTile
      key="certificate"
      overview={overview}
      base={base}
      now={now}
    />,
    endpoint ? null : (
      <DeploymentTile
        key="deployment"
        overview={overview}
        base={base}
        canWrite={canWrite}
        now={now}
      />
    ),
    endpoint || !canWrite ? null : (
      <BackupsTile key="backups" overview={overview} base={base} now={now} />
    ),
  ].filter(Boolean);
  return (
    <div className="w-full space-y-5">
      <PageHeader
        as="h2"
        title="Overview"
        description="How this website is doing, and where to fix what is not."
      />
      {issues.length > 0 ? (
        <Card className="overflow-hidden">
          <CardHeader
            icon={BellRing}
            title="Needs attention"
            description={`${issues.length} item${issues.length === 1 ? "" : "s"}`}
          />
          <IssueList issues={issues} now={now} linkTo="section" />
        </Card>
      ) : null}
      <div
        className={cn(
          "grid gap-5 sm:grid-cols-2",
          tiles.length === 4 && "2xl:grid-cols-4",
        )}
      >
        {tiles}
      </div>
      <DetailsCard
        overview={overview}
        base={base}
        applicationRoot={applicationRoot}
      />
    </div>
  );
}

function Tile({
  icon,
  title,
  href,
  linkLabel,
  tone,
  state,
  children,
}: {
  icon: LucideIcon;
  title: string;
  href: string;
  linkLabel: string;
  tone: BadgeTone;
  state: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={icon}
        title={title}
        actions={
          <Link href={href} className={cardLink}>
            {linkLabel}
          </Link>
        }
      />
      <CardBody className="space-y-2">
        <Badge tone={tone}>{state}</Badge>
        <div className="space-y-1 text-sm text-slate-500">{children}</div>
      </CardBody>
    </Card>
  );
}

function formatPercent(value: number) {
  // Rounded down, so a single failed check never shows as 100%.
  return `${value === 100 ? 100 : Math.floor(value * 100) / 100}%`;
}

/** One bar per hour of the last day, colored by its share of good checks. */
function HourBars({ hours }: { hours: (number | null)[] }) {
  const checked = hours.filter((share) => share !== null);
  const failing = checked.filter((share) => share! < 1).length;
  return (
    <div
      role="img"
      aria-label={`Last 24 hours: ${checked.length} checked, ${failing} with failed checks`}
      className="flex h-6 gap-0.5 pt-1"
    >
      {hours.map((share, index) => (
        <span
          key={index}
          className={cn(
            "flex-1 rounded-sm",
            share === null
              ? "bg-slate-100"
              : share === 1
                ? "bg-emerald-400"
                : share === 0
                  ? "bg-red-500"
                  : "bg-amber-400",
          )}
        />
      ))}
    </div>
  );
}

function UptimeTile({
  overview: { site, uptimeStats: stats },
  base,
  now,
}: {
  overview: Overview;
  base: string;
  now: number;
}) {
  const uptime = site.uptime;
  if (!uptime?.lastCheckAt)
    return (
      <Tile
        icon={Activity}
        title="Uptime"
        href={`${base}/settings`}
        linkLabel="Settings"
        tone="neutral"
        state="Not checked"
      >
        <p>Turn on uptime checks in Settings to hear when it goes down.</p>
      </Tile>
    );
  const [tone, state]: [BadgeTone, string] =
    uptime.status === "up"
      ? ["success", "Up"]
      : uptime.status === "down"
        ? ["danger", "Down"]
        : ["neutral", "Checking"];
  return (
    <Tile
      icon={Activity}
      title="Uptime"
      href={`${base}/settings`}
      linkLabel="Settings"
      tone={tone}
      state={state}
    >
      <p>
        Checked {formatRelative(uptime.lastCheckAt, now)}
        {uptime.statusCode ? ` · HTTP ${uptime.statusCode}` : ""}
      </p>
      {stats.day !== undefined ? (
        <p>
          {formatPercent(stats.day)} in 24 h
          {stats.month !== undefined
            ? ` · ${formatPercent(stats.month)} in 30 days`
            : ""}
          {stats.responseMs !== undefined
            ? ` · ${stats.responseMs} ms average`
            : ""}
        </p>
      ) : null}
      {stats.hours.some((share) => share !== null) ? (
        <HourBars hours={stats.hours} />
      ) : null}
      {uptime.status === "down" && uptime.message ? (
        <p className="line-clamp-2 break-words text-xs">{uptime.message}</p>
      ) : null}
    </Tile>
  );
}

function CertificateTile({
  overview: { site, certificateExpiresAt: expiry, sslDays },
  base,
  now,
}: {
  overview: Overview;
  base: string;
  now: number;
}) {
  const days =
    expiry === undefined
      ? undefined
      : Math.floor((Date.parse(expiry) - now) / DAY_MS);
  const [tone, state]: [BadgeTone, string] =
    days === undefined
      ? ["neutral", "Unknown"]
      : days < 0
        ? ["danger", "Expired"]
        : days < sslDays
          ? ["warning", "Expires soon"]
          : ["success", "Valid"];
  const type = site.certificate?.type;
  return (
    <Tile
      icon={ShieldCheck}
      title="Certificate"
      href={`${base}/certificates`}
      linkLabel="SSL/TLS"
      tone={tone}
      state={state}
    >
      {type ? <p>{CERTIFICATE_TYPES[type] ?? type}</p> : null}
      {expiry ? (
        <p>{certificateWhen(expiry, days!)}</p>
      ) : (
        <p>
          {site.certificate === null
            ? "No certificate is installed."
            : "Expiry is not known yet."}
        </p>
      )}
    </Tile>
  );
}

// Whole days, as in the "expires in N days" warning, plus the date.
function certificateWhen(expiry: string, days: number) {
  const date = dateFormat.format(new Date(expiry));
  if (days < 0) return `Expired on ${date}`;
  if (days === 0) return `Expires today (${date})`;
  return `Expires in ${days} day${days === 1 ? "" : "s"} (${date})`;
}

function DeploymentTile({
  overview: { deployment, site },
  base,
  canWrite,
  now,
}: {
  overview: Overview;
  base: string;
  canWrite: boolean;
  now: number;
}) {
  if (!deployment) {
    // PHP and static websites serve their files as they are, and a reverse
    // proxy serves another server's, so having no deployment is normal there.
    const type = site.type;
    const served = type === "php" || type === "static";
    return (
      <Tile
        icon={Rocket}
        title="Deployment"
        href={`${base}/actions`}
        linkLabel="Deploy"
        tone="neutral"
        state={served || type === "reverse-proxy" ? "Not needed" : "None yet"}
      >
        <p>
          {served
            ? `${type === "php" ? "PHP runs" : "The web server sends"} this website’s files as they are, so changes are live once saved. Deploy is only for Composer or build steps.`
            : type === "reverse-proxy"
              ? "Traffic goes to another server. Deploy the application where it runs."
              : "No deployment has run from Panelavo. An app started another way still serves traffic; Deploy shows whether it is running."}
        </p>
      </Tile>
    );
  }
  const [tone, state] = DEPLOYMENT_STATES[deployment.status] ?? [
    "neutral",
    deployment.status,
  ];
  return (
    <Tile
      icon={Rocket}
      title="Deployment"
      href={`${base}/actions`}
      linkLabel="Operations"
      tone={tone}
      state={state}
    >
      <p>
        {deployment.kind} ·{" "}
        {formatRelative(deployment.finishedAt ?? deployment.createdAt, now)}
      </p>
      {canWrite && deployment.error ? (
        <p className="line-clamp-2 break-words text-xs">{deployment.error}</p>
      ) : null}
    </Tile>
  );
}

function BackupsTile({
  overview: { backups },
  base,
  now,
}: {
  overview: Overview;
  base: string;
  now: number;
}) {
  if (!backups?.enabled)
    return (
      <Tile
        icon={Archive}
        title="Scheduled backups"
        href={`${base}/backups`}
        linkLabel="Backups"
        tone="neutral"
        state="Off"
      >
        <p>No backup schedule. You can still take a backup by hand.</p>
      </Tile>
    );
  const hour = `${String(backups.hour).padStart(2, "0")}:00 UTC`;
  const when =
    backups.frequency === "weekly"
      ? `Weekly on ${WEEKDAYS[backups.weekday ?? 1]} at ${hour}`
      : `Daily at ${hour}`;
  const [tone, state] = (backups.lastOutcome &&
    BACKUP_OUTCOMES[backups.lastOutcome]) || ["info", "Scheduled"];
  return (
    <Tile
      icon={Archive}
      title="Scheduled backups"
      href={`${base}/backups`}
      linkLabel="Backups"
      tone={tone}
      state={state}
    >
      <p>
        {when}
        {backups.lastRunAt
          ? ` · last run ${formatRelative(backups.lastRunAt, now)}`
          : ""}
      </p>
      {(backups.lastOutcome === "failed" ||
        backups.lastOutcome === "retrying") &&
      backups.lastMessage ? (
        <p className="line-clamp-2 break-words text-xs">
          {backups.lastMessage}
        </p>
      ) : null}
    </Tile>
  );
}

function DetailsCard({
  overview: { site },
  base,
  applicationRoot,
}: {
  overview: Overview;
  base: string;
  applicationRoot?: string;
}) {
  const type = site.type
    ? [SITE_TYPE_LABELS[site.type], site.runtimeVersion]
        .filter(Boolean)
        .join(" ")
    : undefined;
  const domains = [site.domain, ...(site.meta?.aliases ?? [])];
  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={Info}
        title="Details"
        actions={
          <Link href={`${base}/settings`} className={cardLink}>
            Settings
          </Link>
        }
      />
      <CardBody>
        <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          {type ? <Detail label="Type">{type}</Detail> : null}
          {site.meta?.parent ? (
            <Detail label="Project endpoint of">
              <Link
                href={`/sites/${encodeURIComponent(site.meta.parent)}/overview`}
                className="font-medium text-panel-700 hover:underline"
              >
                {site.meta.parent}
              </Link>
            </Detail>
          ) : null}
          {site.siteUser ? (
            <Detail label="Site user" mono>
              {site.siteUser}
            </Detail>
          ) : null}
          {site.appPort ? (
            <Detail label="App port" mono>
              {site.appPort}
            </Detail>
          ) : null}
          {site.reverseProxyUrl ? (
            <Detail label="Proxies to" mono>
              {site.reverseProxyUrl}
            </Detail>
          ) : null}
          {applicationRoot ? (
            <Detail label="Application root" mono>
              {applicationRoot}
            </Detail>
          ) : null}
          {site.rootDirectory && site.rootDirectory !== applicationRoot ? (
            <Detail label="Serving root" mono>
              {site.rootDirectory}
            </Detail>
          ) : null}
          <Detail label={domains.length === 1 ? "Domain" : "Domains"}>
            <ul>
              {domains.map((domain) => (
                <li key={domain} className="break-all">
                  {domain}
                </li>
              ))}
            </ul>
          </Detail>
          {site.createdAt && !Number.isNaN(Date.parse(site.createdAt)) ? (
            <Detail label="Created">
              {dateFormat.format(new Date(site.createdAt))}
            </Detail>
          ) : null}
        </dl>
      </CardBody>
    </Card>
  );
}

function Detail({
  label,
  mono = false,
  children,
}: {
  label: string;
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-slate-500">{label}</dt>
      <dd
        className={cn(
          "mt-1 break-words text-sm text-ink",
          mono && "break-all font-mono text-[13px]",
        )}
      >
        {children}
      </dd>
    </div>
  );
}
