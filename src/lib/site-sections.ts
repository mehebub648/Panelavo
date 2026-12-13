export const SITE_SECTIONS = [
  "settings",
  "domains",
  "actions",
  "vhost",
  "databases",
  "certificates",
  "security",
  "users",
  "file-manager",
  "git",
  "env",
  "terminal",
  "backups",
  "cron-jobs",
  "logs",
] as const;

export type SiteSection = (typeof SITE_SECTIONS)[number];

/**
 * Sections that expose files, secrets, credentials or snapshots. Only users
 * with website-write access may read them, from every surface: pages, the
 * browser API, automation tokens and MCP (enforced in getSiteSectionForActor).
 */
export const WRITE_ONLY_SITE_SECTIONS: ReadonlySet<string> = new Set([
  "env",
  "terminal",
  "backups",
  "users",
  "cron-jobs",
  "logs",
  "file-manager",
  "databases",
]);

/**
 * A page in the website workspace: one of the sections above, or the Overview
 * that summarizes them. The Overview reads no CloudPanel section of its own.
 */
export type WorkspacePage = SiteSection | "overview";

/** Short names for the workspace's section tabs. */
export const SITE_SECTION_LABELS: Record<WorkspacePage, string> = {
  overview: "Overview",
  settings: "Settings",
  actions: "Operations",
  git: "Git",
  env: "Environment",
  logs: "Logs",
  "file-manager": "Files",
  terminal: "Terminal",
  databases: "Databases",
  backups: "Backups",
  domains: "Domains",
  certificates: "SSL/TLS",
  security: "Security",
  users: "SSH/FTP",
  vhost: "Vhost",
  "cron-jobs": "Cron jobs",
};

/**
 * The website workspace's tabs. Each section belongs to exactly one group and
 * keeps its own URL; a group's first section is where its tab leads.
 */
export const SITE_SECTION_GROUPS = [
  { id: "overview", label: "Overview", sections: ["overview", "settings"] },
  {
    id: "deploy",
    label: "Deploy",
    sections: ["actions", "git", "env", "logs"],
  },
  { id: "files", label: "Files", sections: ["file-manager"] },
  { id: "terminal", label: "Terminal", sections: ["terminal"] },
  { id: "data", label: "Data", sections: ["databases", "backups"] },
  { id: "domains", label: "Domains", sections: ["domains", "certificates"] },
  {
    id: "advanced",
    label: "Advanced",
    sections: ["security", "users", "vhost", "cron-jobs"],
  },
] as const satisfies readonly {
  id: string;
  label: string;
  sections: readonly WorkspacePage[];
}[];

export type SiteSectionGroup = (typeof SITE_SECTION_GROUPS)[number];

export const SERVICE_SECTIONS: ReadonlySet<string> = new Set([
  "overview",
  "settings",
  "domains",
  "certificates",
  "security",
  "users",
]);

export function isSiteSection(value: string): value is SiteSection {
  return (SITE_SECTIONS as readonly string[]).includes(value);
}
