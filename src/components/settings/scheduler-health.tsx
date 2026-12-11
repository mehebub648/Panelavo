import { Badge, type BadgeTone } from "@/components/ui/badge";
import { CardBody } from "@/components/ui/card";
import { getSchedulerProgress } from "@/server/health/scheduler-progress";

const statusTones = {
  healthy: "success",
  running: "info",
  failed: "danger",
  stale: "warning",
  pending: "neutral",
} as const satisfies Record<string, BadgeTone>;

function formatTime(value?: string) {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toISOString();
}

export async function SchedulerHealth() {
  const items = await getSchedulerProgress();
  const needsAttention = items.some((item) =>
    ["failed", "stale"].includes(item.status),
  );
  return (
    <CardBody className="space-y-3">
      {needsAttention ? <Badge tone="warning">Needs attention</Badge> : null}
      {items.map((item) => (
        <div
          key={item.name}
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-slate-100 p-3"
        >
          <div>
            <p className="text-sm font-semibold text-slate-800">
              {item.label}
            </p>
            <p className="mt-1 text-xs text-slate-500">{item.message}</p>
            <p className="mt-1 text-xs text-slate-500">
              Last success: {formatTime(item.lastSuccessAt)}
              {item.lastFailureAt ? (
                <> · Last failure: {formatTime(item.lastFailureAt)}</>
              ) : null}
            </p>
          </div>
          <Badge tone={statusTones[item.status]}>{item.status}</Badge>
        </div>
      ))}
      <p className="text-xs text-slate-500">
        These checks show progress inside Panelavo. Use an external uptime
        monitor to detect a stopped panel or server.
      </p>
    </CardBody>
  );
}
