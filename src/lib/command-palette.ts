import type { LucideIcon } from "lucide-react";
import {
  SERVICE_SECTIONS,
  SITE_SECTION_GROUPS,
  SITE_SECTION_LABELS,
  type SiteSectionGroup,
} from "@/lib/site-sections";

/** A website, as much of it as the palette needs. */
export type PaletteSite = {
  domain: string;
  label?: string;
  meta?: { aliases?: string[]; parent?: string };
};

/** A panel page or an action such as signing out. */
export type PaletteCommand = {
  label: string;
  href?: string;
  run?: () => void;
  icon?: LucideIcon;
  /** The sidebar group, which is searched too. */
  group?: string;
};

export type PaletteHeading =
  "Website sections" | "Pages" | "Websites" | "Actions";

export type PaletteResult = {
  id: string;
  heading: PaletteHeading;
  label: string;
  detail?: string;
  href?: string;
  run?: () => void;
  icon?: LucideIcon;
  /** Set on website sections, for their tab's icon. */
  sectionGroup?: SiteSectionGroup["id"];
};

const MAX_SECTIONS = 20;
const MAX_WEBSITES = 50;

const displayName = (site: PaletteSite) =>
  site.meta?.aliases?.[0] || site.domain;

const siteText = (site: PaletteSite) =>
  [site.domain, ...(site.meta?.aliases ?? []), site.label ?? ""]
    .join(" ")
    .toLowerCase();

const siteBase = (site: PaletteSite) =>
  `/sites/${encodeURIComponent(site.domain)}`;

function siteDetail(site: PaletteSite) {
  if (site.meta?.parent) return `Project endpoint of ${site.meta.parent}`;
  return displayName(site) === site.domain ? undefined : site.domain;
}

/**
 * Palette results for a query, in display order: website sections, pages,
 * websites, then actions. Every word of the query must appear in a result.
 * Sections appear only while typing, and only for the website being viewed or
 * a website the query also names, so "files" opens this website's Files and
 * "shop files" another one's.
 */
export function paletteResults(
  query: string,
  {
    pages,
    actions,
    sites,
    currentDomain,
  }: {
    pages: PaletteCommand[];
    actions: PaletteCommand[];
    sites: PaletteSite[];
    currentDomain?: string;
  },
): PaletteResult[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => words.every((word) => text.includes(word));
  const sorted = [...sites].sort(
    (a, b) =>
      Number(b.domain === currentDomain) - Number(a.domain === currentDomain) ||
      displayName(a).localeCompare(displayName(b)),
  );
  const sections: PaletteResult[] = [];
  if (words.length)
    for (const site of sorted) {
      const named = siteText(site);
      const viewing = site.domain === currentDomain;
      if (!viewing && !words.some((word) => named.includes(word))) continue;
      for (const group of SITE_SECTION_GROUPS)
        for (const page of group.sections) {
          // Project endpoints have only the sections their workspace shows.
          if (site.meta?.parent && !SERVICE_SECTIONS.has(page)) continue;
          const text =
            `${SITE_SECTION_LABELS[page]} ${group.label} ${page}`.toLowerCase();
          if (!words.some((word) => text.includes(word))) continue;
          if (
            !words.every((word) => text.includes(word) || named.includes(word))
          )
            continue;
          if (sections.length < MAX_SECTIONS)
            sections.push({
              id: `section:${site.domain}:${page}`,
              heading: "Website sections",
              label: SITE_SECTION_LABELS[page],
              detail: displayName(site),
              href: `${siteBase(site)}/${page}`,
              sectionGroup: group.id,
            });
        }
    }
  const command = (heading: PaletteHeading) => (item: PaletteCommand) => ({
    id: `${heading}:${item.label}`,
    heading,
    label: item.label,
    href: item.href,
    run: item.run,
    icon: item.icon,
  });
  const commandText = (item: PaletteCommand) =>
    `${item.label} ${item.group ?? ""}`.toLowerCase();
  return [
    ...sections,
    ...pages.filter((item) => matches(commandText(item))).map(command("Pages")),
    ...sorted
      .filter((site) => matches(siteText(site)))
      .slice(0, MAX_WEBSITES)
      .map((site) => ({
        id: `site:${site.domain}`,
        heading: "Websites" as const,
        label: displayName(site),
        detail: siteDetail(site),
        href: `${siteBase(site)}/overview`,
      })),
    ...actions
      .filter((item) => matches(commandText(item)))
      .map(command("Actions")),
  ];
}

/** The website a panel path is inside, if any. */
export function siteFromPath(pathname: string) {
  const segment = /^\/sites\/([^/]+)\//.exec(pathname)?.[1];
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}
