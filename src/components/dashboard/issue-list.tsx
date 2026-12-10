import Link from "next/link";
import { AlertTriangle, CircleAlert } from "lucide-react";
import { formatRelative } from "@/lib/format";
import { SITE_SECTION_LABELS } from "@/lib/site-sections";
import { cn } from "@/lib/utils";
import type { HealthIssue } from "@/server/health/site-health";

/**
 * Health problems, most urgent first. Each links to the website section that
 * fixes it: by website name on the Dashboard, by section name on a website's
 * own Overview.
 */
export function IssueList({
  issues,
  now,
  linkTo = "site",
}: {
  issues: HealthIssue[];
  now: number;
  linkTo?: "site" | "section";
}) {
  return (
    <ul className="divide-y divide-slate-100">
      {issues.map((issue) => (
        <IssueRow
          key={`${issue.domain}:${issue.section}:${issue.title}`}
          issue={issue}
          now={now}
          linkTo={linkTo}
        />
      ))}
    </ul>
  );
}

function IssueRow({
  issue,
  now,
  linkTo,
}: {
  issue: HealthIssue;
  now: number;
  linkTo: "site" | "section";
}) {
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
            {linkTo === "site"
              ? issue.site
              : `Open ${SITE_SECTION_LABELS[issue.section]}`}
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
