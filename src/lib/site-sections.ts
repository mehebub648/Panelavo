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

/** Short names for the workspace's section tabs. */
export const SITE_SECTION_LABELS: Record<SiteSection, string> = {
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
  { id: "settings", label: "Settings", sections: ["settings"] },
  {
    id: "deploy",
    label: "Deploy",
    sections: ["actions", "git", "env", "logs"],
  },
  { id: "files", label: "Files", sections: ["file-manager", "terminal"] },
  { id: "data", label: "Data", sections: ["databases", "backups"] },
  { id: "domains", label: "Domains", sections: ["domains", "certificates"] },
  { id: "access", label: "Access", sections: ["security", "users"] },
  { id: "advanced", label: "Advanced", sections: ["vhost", "cron-jobs"] },
] as const satisfies readonly {
  id: string;
  label: string;
  sections: readonly SiteSection[];
}[];

export type SiteSectionGroup = (typeof SITE_SECTION_GROUPS)[number];

export const SERVICE_SECTIONS: ReadonlySet<string> = new Set([
  "settings",
  "domains",
  "certificates",
  "security",
  "users",
]);

export function isSiteSection(value: string): value is SiteSection {
  return (SITE_SECTIONS as readonly string[]).includes(value);
}
