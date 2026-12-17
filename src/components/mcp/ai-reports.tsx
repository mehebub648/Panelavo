import { MessageSquareWarning } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { CollapsibleCard } from "@/components/ui/card";
import type { SavedReport } from "@/server/feedback/store";

const categories = {
  bug: "Bug",
  limitation: "Missing capability",
  improvement: "Suggestion",
} as const;
const delivery = {
  sent: "Sent to Panelavo",
  waiting: "Waiting to send",
  local: "Only on this panel",
} as const;
const details = [
  ["steps", "Steps"],
  ["expected", "Expected"],
  ["actual", "Actual"],
  ["workaround", "Workaround"],
] as const;

/** What assistants reported on this panel, for its Super Admin. */
export function AiReports({
  reports,
}: {
  reports: Omit<SavedReport, "fingerprint">[];
}) {
  return (
    <CollapsibleCard
      icon={MessageSquareWarning}
      title={`Reports from your assistants (${reports.length})`}
      description="Panelavo problems and ideas your assistants submitted while working. They describe Panelavo, not your websites."
    >
      {reports.length ? (
        <ul className="divide-y divide-slate-100">
          {reports.map((report) => (
            <li key={report.id} className="px-5 py-4 sm:px-6">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="neutral">
                  {categories[report.fields.category]}
                </Badge>
                <p className="font-semibold text-slate-800">
                  {report.fields.title}
                </p>
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-slate-600">
                {report.fields.description}
              </p>
              {details.map(([key, label]) =>
                report.fields[key] ? (
                  <p
                    key={key}
                    className="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-slate-500"
                  >
                    <b className="text-slate-700">{label}:</b>{" "}
                    {report.fields[key]}
                  </p>
                ) : null,
              )}
              <p className="mt-2 text-xs text-slate-400">
                {report.createdAt.slice(0, 16).replace("T", " ")} UTC ·{" "}
                {report.username}
                {report.fields.client ? ` · ${report.fields.client}` : ""}
                {report.fields.toolName ? ` · ${report.fields.toolName}` : ""} ·
                v{report.version} · {delivery[report.delivery]}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 py-6 text-sm text-slate-500 sm:px-6">
          Nothing has been reported yet.
        </p>
      )}
    </CollapsibleCard>
  );
}
