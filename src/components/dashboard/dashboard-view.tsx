import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  BellRing,
  CircleAlert,
  CircleCheck,
  Globe2,
  Plus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { HealthIssue, HealthSummary } from "@/server/health/site-health";
import type { ResourceHistoryPoint } from "@/types/cloudpanel";

export type DashboardServer = {
  /** The newest resource sample, if the sampler has taken one. */
  point?: ResourceHistoryPoint;
  /** Alert thresholds, in percent. */
  limits: { cpu: number; memory: number; disk: number };
};

const cardLink =
  "text-sm font-semibold text-panel-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500";

/** The panel's landing page: what needs attention, then the overall picture. */
export function DashboardView({
  summary,
  server,
  canCreateSites,
  now,
}: {
  /** Null when the website list could not be loaded. */
  summary: HealthSummary | null;
  /** Only for managers and Super Admins. */
  server?: DashboardServer;
  canCreateSites: boolean;
  now: number;
}) {
  const issues = summary?.issues ?? [];
  const unmonitored = summary ? summary.sites - summary.monitored : 0;
  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        title="Dashboard"
        description="What needs attention across your websites and this server."
        actions={
          canCreateSites ? (
            <Button asChild>
              <Link href="/sites/new">
                <Plus className="h-4 w-4" />
                Add website
              </Link>
            </Button>
          ) : undefined
        }
      />
      <div className="grid items-start gap-5 lg:grid-cols-3">
        <Card className="overflow-hidden lg:col-span-2">
          <CardHeader
            icon={BellRing}
            title="Needs attention"
            description={
              summary === null
                ? "Website health could not be checked."
                : issues.length
                  ? `${issues.length} item${issues.length === 1 ? "" : "s"}`
                  : "All clear"
            }
          />
          {summary === null ? (
            <CardBody>
              <p role="alert" className="text-sm text-amber-800">
                The website list could not be loaded from CloudPanel. Refresh
                this page to try again.
              </p>
            </CardBody>
          ) : issues.length === 0 ? (
            <CardBody>
              <EmptyState
                icon={CircleCheck}
                title="Nothing needs attention"
                description="Monitored websites are up, their certificates are current, and no recent deployment or scheduled backup has failed."
              />
            </CardBody>
          ) : (
            <ul className="divide-y divide-slate-100">
              {issues.map((issue) => (
                <IssueRow
                  key={`${issue.domain}:${issue.section}:${issue.title}`}
                  issue={issue}
                  now={now}
                />
              ))}
            </ul>
          )}
        </Card>
        <div className="space-y-5">
          <Card className="overflow-hidden">
            <CardHeader
              icon={Globe2}
              title="Websites"
              actions={
                <Link href="/sites" className={cardLink}>
                  View all
                </Link>
              }
            />
            <CardBody className="space-y-4">
              <dl className="grid grid-cols-3 gap-3 text-center">
                <Stat label="Websites" value={summary?.sites} />
                <Stat label="Monitored" value={summary?.monitored} />
                <Stat
                  label="Down"
                  value={summary?.down}
                  alert={Boolean(summary?.down)}
                />
              </dl>
              {unmonitored > 0 ? (
                <p className="text-xs leading-5 text-slate-500">
                  {unmonitored} website{unmonitored === 1 ? " has" : "s have"}{" "}
                  no uptime check. Turn it on in a website&apos;s Settings.
                </p>
              ) : null}
            </CardBody>
          </Card>
          {server ? <ServerCard server={server} now={now} /> : null}
        </div>
      </div>
    </div>
  );
}

function IssueRow({ issue, now }: { issue: HealthIssue; now: number }) {
  const critical = issue.severity === "critical";
  const Icon = critical ? CircleAlert : AlertTriangle;
  // A future time (a certificate's expiry) is already in the title.
  const past = issue.at && Date.parse(issue.at) <= now;
  return (
    <li className="flex items-start gap-3 px-5 py-4 sm:px-6">
      <Icon
        aria-hidden="true"
        className={cn(
          "mt-0.5 h-5 w-5 shrink-0",
          critical ? "text-red-600" : "text-amber-600",
        )}
      />
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-ink">
          <span className="sr-only">
            {critical ? "Critical: " : "Warning: "}
          </span>
          {issue.title}
        </p>
        <p className="mt-0.5 text-sm text-slate-500">
          <Link
            href={`/sites/${encodeURIComponent(issue.domain)}/${issue.section}`}
            className="font-medium text-panel-700 hover:underline"
          >
            {issue.site}
          </Link>
          {past ? ` · ${formatRelative(issue.at!, now)}` : null}
        </p>
        {issue.detail ? (
          <p className="mt-1 line-clamp-2 break-words text-xs text-slate-500">
            {issue.detail}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function Stat({
  label,
  value,
  alert = false,
}: {
  label: string;
  value?: number;
  alert?: boolean;
}) {
  return (
    <div className="rounded-xl bg-slate-50 px-2 py-3">
      <dt className="text-xs font-medium text-slate-500">{label}</dt>
      <dd
        className={cn(
          "mt-1 text-xl font-bold tabular-nums",
          alert ? "text-red-600" : "text-ink",
        )}
      >
        {value ?? "—"}
      </dd>
    </div>
  );
}

function ServerCard({ server, now }: { server: DashboardServer; now: number }) {
  const { point, limits } = server;
  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={Activity}
        title="Server"
        description={
          point ? `Sampled ${formatRelative(point.t, now)}` : undefined
        }
        actions={
          <Link href="/resources" className={cardLink}>
            Details
          </Link>
        }
      />
      <CardBody className="space-y-4">
        {point ? (
          <>
            <Meter label="CPU" value={point.cpu} limit={limits.cpu} />
            <Meter label="Memory" value={point.mem} limit={limits.memory} />
            <Meter label="Disk" value={point.disk} limit={limits.disk} />
          </>
        ) : (
          <p className="text-sm text-slate-500">
            No sample yet. The server is measured every minute.
          </p>
        )}
      </CardBody>
    </Card>
  );
}

function Meter({
  label,
  value,
  limit,
}: {
  label: string;
  value: number;
  limit: number;
}) {
  const percent = Math.max(0, Math.min(100, Math.round(value)));
  const high = value >= limit;
  return (
    <div>
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium text-slate-700">{label}</span>
        <span
          className={cn(
            "font-semibold tabular-nums",
            high ? "text-amber-700" : "text-ink",
          )}
        >
          {percent}%
        </span>
      </div>
      <div
        role="meter"
        aria-label={`${label} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-100"
      >
        <div
          className={cn(
            "h-full rounded-full",
            high ? "bg-amber-500" : "bg-panel-600",
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
