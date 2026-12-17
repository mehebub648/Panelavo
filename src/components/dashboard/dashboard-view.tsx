import Link from "next/link";
import {
  Activity,
  BellRing,
  CalendarClock,
  CircleCheck,
  Globe2,
  Plus,
  Server,
} from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import {
  describeServerExpiry,
  serverExpiry,
  type ServerExpiry,
  type ServerExpiryLevel,
} from "@/lib/server-expiry";
import { IssueList } from "@/components/dashboard/issue-list";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { CopyValue } from "@/components/ui/copy-value";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { formatBytes, formatRelative, formatUptime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { HealthSummary } from "@/server/health/site-health";
import type {
  ResourceHistoryPoint,
  ServerInformation,
} from "@/types/cloudpanel";

export type DashboardServer = {
  /** The newest resource sample, if the sampler has taken one. */
  point?: ResourceHistoryPoint;
  /** Alert thresholds, in percent. */
  limits: { cpu: number; memory: number; disk: number; steal: number };
  /** YYYY-MM-DD the server is paid until, or "" when not tracked. */
  expiresOn?: string;
  canEditExpiry?: boolean;
  /** Addresses, OS and hardware, read locally by the panel. */
  details?: DashboardServerDetails;
};

export type DashboardServerDetails = Pick<
  ServerInformation,
  | "ipv4Addresses"
  | "ipv6Addresses"
  | "os"
  | "memoryTotalBytes"
  | "diskTotalBytes"
  | "uptimeSeconds"
>;

const EXPIRY_TONES: Record<ServerExpiryLevel, [BadgeTone, string]> = {
  ok: ["success", "Active"],
  warning: ["warning", "Renew soon"],
  critical: ["danger", "Renew now"],
  expired: ["danger", "Expired"],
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
  const expiry = server ? serverExpiry(server.expiresOn, now) : null;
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
      {expiry && expiry.level !== "ok" ? (
        <ExpiryBanner expiry={expiry} />
      ) : null}
      <div className="grid items-start gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          {server ? (
            <ExpiryCard
              expiry={expiry}
              canEdit={Boolean(server.canEditExpiry)}
            />
          ) : null}
          <Card className="overflow-hidden">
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
                  description="Monitored websites are up, certificates are current, and no recent deployment or scheduled backup has failed."
                />
              </CardBody>
            ) : (
              <IssueList issues={issues} now={now} />
            )}
          </Card>
          {server?.details ? <DetailsCard details={server.details} /> : null}
        </div>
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

const dateFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeZone: "UTC",
});

function expiryDate(expiry: ServerExpiry) {
  return dateFormat.format(new Date(`${expiry.date}T00:00:00Z`));
}

function ExpiryBanner({ expiry }: { expiry: ServerExpiry }) {
  const warning = expiry.level === "warning";
  return (
    <div
      role={warning ? "status" : "alert"}
      className={cn(
        "flex items-start gap-3 rounded-2xl border p-4 text-sm",
        warning
          ? "border-amber-200 bg-amber-50 text-amber-900"
          : "border-red-200 bg-red-50 text-red-800",
      )}
    >
      <CalendarClock className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
      <p>
        <span className="font-semibold">
          {expiry.level === "expired"
            ? "This server has expired."
            : `This server expires in ${expiry.days} day${expiry.days === 1 ? "" : "s"}.`}
        </span>{" "}
        Expiry date {expiryDate(expiry)}. Renew it, then update the date in
        Settings.
      </p>
    </div>
  );
}

function ExpiryCard({
  expiry,
  canEdit,
}: {
  expiry: ServerExpiry | null;
  canEdit: boolean;
}) {
  const [tone, label] = expiry ? EXPIRY_TONES[expiry.level] : [];
  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={CalendarClock}
        title="Server expiry"
        actions={
          canEdit ? (
            <Link href="/settings#server-identity" className={cardLink}>
              {expiry ? "Renew date" : "Set date"}
            </Link>
          ) : undefined
        }
      />
      <CardBody>
        {expiry ? (
          <div className="flex items-end justify-between gap-3">
            <div>
              <p
                className={cn(
                  "text-2xl font-bold tabular-nums",
                  expiry.level === "ok"
                    ? "text-ink"
                    : expiry.level === "warning"
                      ? "text-amber-700"
                      : "text-red-600",
                )}
              >
                {describeServerExpiry(expiry)}
              </p>
              <p className="mt-1 text-sm text-slate-500">
                Expiry date {expiryDate(expiry)}
              </p>
            </div>
            <Badge tone={tone}>{label}</Badge>
          </div>
        ) : (
          <p className="text-sm text-slate-500">
            No expiry date is set.{" "}
            {canEdit
              ? "Add the date this server is paid until to get a countdown and renewal alerts."
              : "A Super Admin can add it in Settings."}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

function DetailsCard({ details }: { details: DashboardServerDetails }) {
  const facts = [
    ["IPv4", details.ipv4Addresses.join(", ") || "Not available"],
    ["IPv6", details.ipv6Addresses.join(", ") || "Not available"],
    ["Operating system", details.os],
    ["Memory", formatBytes(details.memoryTotalBytes)],
    ["Disk", formatBytes(details.diskTotalBytes)],
    ["Uptime", formatUptime(details.uptimeSeconds)],
  ];
  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={Server}
        title="Server details"
        description="Select any value to copy it."
        actions={
          <Link href="/information" className={cardLink}>
            More
          </Link>
        }
      />
      <CardBody>
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
          {facts.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs font-medium text-slate-500">{label}</dt>
              <dd className="mt-0.5 text-sm font-semibold text-ink">
                <CopyValue value={value} className="break-all px-1 py-0.5">
                  {value}
                </CopyValue>
              </dd>
            </div>
          ))}
        </dl>
      </CardBody>
    </Card>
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
            {point.steal !== undefined && (
              <p
                className={cn(
                  "-mt-2 text-xs tabular-nums",
                  point.steal >= limits.steal
                    ? "font-semibold text-amber-700"
                    : "text-slate-500",
                )}
              >
                CPU steal {point.steal}% (alert at {limits.steal}%)
              </p>
            )}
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
