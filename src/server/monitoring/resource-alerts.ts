import type { ResourceHistoryPoint } from "@/types/cloudpanel";
import { sendNotification } from "@/server/notifications/send";
import { mutateMetrics, type MetricName, type MetricState } from "./store";

// Counters stop at `required`: larger values change nothing, and a steady state
// then leaves the stored metrics untouched.
export function evaluateMetric(state: MetricState, value: number, threshold: number, required: number) {
  const next = { ...state };
  if (value >= threshold) { next.breaches = Math.min(next.breaches + 1, required); next.recoveries = 0; if (!next.active && next.breaches >= required) { next.active = true; return { state: next, event: "alert" as const }; } }
  else { next.breaches = 0; next.recoveries = Math.min(next.recoveries + 1, required); if (next.active && next.recoveries >= required) { next.active = false; return { state: next, event: "recovery" as const }; } }
  return { state: next };
}

const METRICS = [["cpu", "cpu", "CPU"], ["memory", "mem", "Memory"], ["disk", "disk", "Disk"], ["steal", "steal", "CPU steal"]] as const satisfies readonly (readonly [MetricName, keyof ResourceHistoryPoint, string])[];
// A point without steal (the first sample after a start) counts as 0%, like its CPU value.
const value = (point: ResourceHistoryPoint, field: (typeof METRICS)[number][1]) => point[field] ?? 0;
const MESSAGES: Partial<Record<MetricName, string>> = { steal: " The hypervisor is giving this server's CPU time to other virtual machines on the same host; ask the provider about a noisy neighbour or a move to another host." };

export async function evaluateResourceAlerts(point: ResourceHistoryPoint) {
  const { results, settings } = await mutateMetrics((metrics, settings) => Object.fromEntries(METRICS.map(([name, field]) => [name, settings.resources.enabled ? evaluateMetric(metrics[name], value(point, field), settings.resources[name], settings.resources.consecutiveSamples) : { state: { breaches: 0, recoveries: 0, active: false } }])) as Record<MetricName, ReturnType<typeof evaluateMetric>>);
  for (const [name, field, label] of METRICS) {
    const { event } = results[name];
    if (!event) continue;
    await sendNotification({ title: event === "alert" ? `${label} threshold exceeded` : `${label} usage recovered`, message: `${label} usage is ${value(point, field)}% (threshold ${settings.resources[name]}%).${event === "alert" ? MESSAGES[name] ?? "" : ""}`, severity: event === "alert" ? "critical" : "recovery", event: `resources.${name}.${event}` });
  }
}
