"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Code2,
  Database,
  Files,
  Gauge,
  Globe2,
  Rocket,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  SERVICE_SECTIONS,
  SITE_SECTION_GROUPS,
  SITE_SECTION_LABELS,
  type SiteSectionGroup,
  type WorkspacePage,
} from "@/lib/site-sections";

/** The icon of each workspace tab, also used by the command palette. */
export const SITE_GROUP_ICONS: Record<SiteSectionGroup["id"], LucideIcon> = {
  overview: Gauge,
  deploy: Rocket,
  files: Files,
  data: Database,
  domains: Globe2,
  access: ShieldCheck,
  advanced: Code2,
};

/**
 * Website workspace navigation: one row of groups, and a second row for the
 * sections inside the active group. Every section keeps its own URL. Project
 * endpoints only show the sections they support. Connected-server workspaces
 * have no Overview page and pass `overview={false}`.
 */
export function SiteSectionNav({
  domain,
  serviceSite = false,
  routeBase = "/sites",
  overview = true,
}: {
  domain: string;
  serviceSite?: boolean;
  routeBase?: string;
  overview?: boolean;
}) {
  const pathname = usePathname();
  const base = `${routeBase}/${encodeURIComponent(domain)}`;
  const current = pathname.startsWith(`${base}/`)
    ? pathname.slice(base.length + 1).split("/")[0]
    : "";
  const groups = SITE_SECTION_GROUPS.map((group) => {
    const sections = (group.sections as readonly WorkspacePage[]).filter(
      (page) =>
        (overview || page !== "overview") &&
        (!serviceSite || SERVICE_SECTIONS.has(page)),
    );
    // A tab left with a single page is named after that page.
    const label =
      sections.length === 1 ? SITE_SECTION_LABELS[sections[0]] : group.label;
    return { id: group.id, label, sections };
  }).filter((group) => group.sections.length > 0);
  const activeGroup = groups.find((group) =>
    (group.sections as readonly string[]).includes(current),
  );
  return (
    <div className="space-y-3">
      <div className="-mx-4 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:-mx-8 sm:px-8">
        <nav
          aria-label={`${domain} tools`}
          className="flex w-max min-w-full gap-1 rounded-2xl border border-slate-200/60 bg-slate-100/50 p-1"
        >
          {groups.map((group) => {
            const Icon = SITE_GROUP_ICONS[group.id];
            const active = group === activeGroup;
            return (
              <Link
                key={group.id}
                href={`${base}/${group.sections[0]}`}
                aria-current={
                  active
                    ? group.sections.length === 1
                      ? "page"
                      : "true"
                    : undefined
                }
                className={cn(
                  "flex h-10 shrink-0 items-center gap-2 rounded-xl px-3 text-sm font-medium transition-all duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500",
                  active
                    ? "bg-white text-panel-700 shadow-sm ring-1 ring-slate-200/50"
                    : "text-slate-500 hover:bg-slate-200/50 hover:text-slate-900",
                )}
              >
                <Icon
                  className={cn(
                    "h-4 w-4 transition-colors",
                    active ? "text-panel-600" : "text-slate-400",
                  )}
                />
                {group.label}
              </Link>
            );
          })}
        </nav>
      </div>
      {activeGroup && activeGroup.sections.length > 1 && (
        <nav
          aria-label={`${activeGroup.label} sections`}
          className="flex gap-1 overflow-x-auto border-b border-slate-200 [scrollbar-width:none]"
        >
          {activeGroup.sections.map((section) => {
            const active = section === current;
            return (
              <Link
                key={section}
                href={`${base}/${section}`}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500",
                  active
                    ? "border-panel-600 text-panel-700"
                    : "border-transparent text-slate-500 hover:text-slate-900",
                )}
              >
                {SITE_SECTION_LABELS[section]}
              </Link>
            );
          })}
        </nav>
      )}
    </div>
  );
}
