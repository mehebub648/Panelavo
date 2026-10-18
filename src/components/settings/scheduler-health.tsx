import { getSchedulerProgress } from "@/server/health/scheduler-progress";

const statusStyles = {
  healthy: "bg-emerald-50 text-emerald-700",
  running: "bg-blue-50 text-blue-700",
  failed: "bg-red-50 text-red-700",
  stale: "bg-amber-50 text-amber-800",
  pending: "bg-slate-100 text-slate-600",
} as const;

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
    <details
      className="rounded-2xl border bg-white p-5"
      id="background-services"
    >
      <summary className="cursor-pointer font-bold">
        Background services
        {needsAttention ? (
          <span className="ml-2 text-sm font-medium text-amber-700">
            Needs attention
          </span>
        ) : null}
      </summary>
      <div className="mt-4 space-y-3">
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
            <span
              className={
                "rounded-full px-2.5 py-1 text-xs font-semibold " +
                statusStyles[item.status]
              }
            >
              {item.status}
            </span>
          </div>
        ))}
        <p className="text-xs text-slate-500">
          These checks show progress inside Panelavo. Use an external uptime
          monitor to detect a stopped panel or server.
        </p>
      </div>
    </details>
  );
}
