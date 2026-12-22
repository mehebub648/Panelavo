import { notFound } from "next/navigation";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { requireAccessibleSiteOrRedirect } from "@/server/auth/site-access";
import { SiteSettings } from "@/components/sites/site-settings";
import { LinkedServices } from "@/components/sites/linked-services";
import { MoveSite } from "@/components/sites/move-site";
import { DomainsManager } from "@/components/sites/domains-manager";
import { SiteSectionManager } from "@/components/sites/site-section-manager";
import { GitManager } from "@/components/sites/git-manager";
import { ActionsManager } from "@/components/sites/actions-manager";
import {
  EnvironmentUnavailable,
  EnvManager,
  type EnvSectionData,
} from "@/components/sites/env-manager";
import { TerminalManager, type TerminalData } from "@/components/sites/terminal-manager";
import { BackupsManager, type BackupsData } from "@/components/sites/backups-manager";
import { getServerPublicIp } from "@/server/network/server-ip";
import { getDatabaseManagerUrl } from "@/server/sites/database-manager";
import { getSiteMeta } from "@/server/sites/site-meta";
import { getSiteLabel } from "@/server/sites/site-labels";
import { getSiteRootOverride } from "@/server/sites/site-root-overlay";
import { getBackupSchedule } from "@/server/backups/schedule";
import { getOffsiteDestination, listOffsiteBackups } from "@/server/backups/offsite";
import { getUptime } from "@/server/monitoring/store";
import { SERVICE_SECTIONS } from "@/components/sites/site-sections";
import { WRITE_ONLY_SITE_SECTIONS } from "@/lib/site-sections";
import type { OperationsData } from "@/types/operations";
import { PageHeader } from "@/components/ui/page-header";

const titles: Record<string, string> = {
  settings: "Settings",
  domains: "Domains",
  actions: "Operations",
  vhost: "Vhost",
  databases: "Databases",
  certificates: "SSL/TLS",
  security: "Security",
  users: "SSH/FTP",
  "file-manager": "File Manager",
  git: "Git & Deploy",
  terminal: "Terminal",
  backups: "Backups",
  "cron-jobs": "Cron Jobs",
  logs: "Logs",
  env: "Environment",
};
const descriptions: Record<string, string> = {
  settings: "Project root, serving directory, runtime, and core website configuration.",
  domains: "System domain, your own domains, DNS, and SSL for this website.",
  actions: "Deployment readiness, runtime and lifecycle controls.",
  vhost: "Review and update the NGINX configuration for this website.",
  databases: "Create databases and manage their associated users.",
  certificates: "Issue, renew, and review TLS certificates.",
  security: "Control blocked traffic, authentication, and proxy access.",
  users: "Manage shell and file-transfer access to this website.",
  "file-manager": "Browse and organize files in the project root.",
  git: "Manage repository status, remotes, branches, commits, pulls, and pushes.",
  terminal: "Run commands as the website's system user, in the browser or over SSH.",
  backups: "Snapshot and restore this website's files and databases.",
  "cron-jobs": "Create and review recurring background commands.",
  logs: "Inspect available log files and clear them when needed.",
  env: "Edit the application's .env files. The main .env is also exported to the site user's shell, cron jobs and Terminal.",
};

export default async function SiteSectionPage({
  params,
}: {
  params: Promise<{ domain: string; section: string }>;
}) {
  const { domain: encodedDomain, section } = await params;
  if (!titles[section]) notFound();
  const domain = decodeURIComponent(encodedDomain);
  // Local metadata is read alongside the live access check; nothing renders
  // unless that check passes.
  const [{ session, site }, siteMeta] = await Promise.all([
    requireAccessibleSiteOrRedirect(domain, { allowDuringUpdate: true }),
    getSiteMeta(domain),
  ]);
  // Project endpoints are proxy-only sites: everything operational (files,
  // databases, operations, backups, …) lives on their parent website.
  if (siteMeta?.parent && !SERVICE_SECTIONS.has(section)) notFound();
  const cloudPanel = getCloudPanelClient();
  const canWrite =
    session.user.canCreateSites || session.user.panelRole === "admin";
  if (!canWrite && section !== "env" && WRITE_ONLY_SITE_SECTIONS.has(section))
    return (
      <div className="w-full space-y-5">
        <PageHeader as="h2" title={titles[section]} description={descriptions[section]} />
        <div className="rounded-2xl border border-slate-200 bg-white p-5 text-sm text-slate-700 shadow-card">
          This section needs website-write access. Ask a Panelavo administrator if you need it.
        </div>
      </div>
    );
  if (section === "settings") {
    const [uptime, applicationRootDirectory, label] = await Promise.all([
      getUptime(domain),
      getSiteRootOverride(domain),
      getSiteLabel(domain, site.id),
    ]);
    const mergedSite = {
      ...site,
      label,
      applicationRootDirectory: applicationRootDirectory ?? site.rootDirectory,
      ...(siteMeta ? { meta: siteMeta } : {}),
    };
    return (
      <div className="w-full space-y-5">
        <SiteSettings initialSite={mergedSite} user={session.user} uptime={uptime} />
        {siteMeta && !siteMeta.parent ? (
          <LinkedServices parentDomain={domain} canWrite={canWrite} />
        ) : null}
        {session.user.panelRole === "super-admin" && !siteMeta?.parent ? (
          <MoveSite domain={domain} defaultOpen={site.move?.side === "out"} />
        ) : null}
      </div>
    );
  }
  if (section === "env") {
    // Environment values are secrets: they are only loaded and rendered for
    // users who can already manage this website's files. Project endpoints run
    // no app of their own and never reach this section.
    const env = canWrite
      ? await cloudPanel
          .getSiteSection(session.record.cloudPanel, domain, "env")
          .catch(() => undefined)
      : null;
    return (
      <div className="w-full space-y-5">
        <PageHeader as="h2" title={titles.env} description={descriptions.env} />
        {!canWrite ? (
          <p className="rounded-2xl border border-slate-200 bg-white p-5 text-sm text-slate-500 shadow-card">
            Only users who can change this website can see its environment
            variables.
          </p>
        ) : env ? (
          <EnvManager
            domain={domain}
            initialData={env as EnvSectionData}
            canWrite={canWrite}
          />
        ) : (
          <EnvironmentUnavailable />
        )}
      </div>
    );
  }
  if (section === "terminal") {
    const [terminal, host] = await Promise.all([
      cloudPanel.getSiteSection(session.record.cloudPanel, domain, "terminal"),
      getServerPublicIp(),
    ]);
    const terminalData = { ...(terminal as Omit<TerminalData, "host">), host };
    return (
      <div className="w-full space-y-5">
        <PageHeader as="h2"
          title="Terminal"
          description={descriptions.terminal}
        />
        <TerminalManager
          domain={domain}
          initialData={terminalData}
          canWrite={canWrite}
        />
      </div>
    );
  }
  if (section === "backups") {
    const [backups, schedule, destination, offsiteItems] = await Promise.all([
      cloudPanel.getSiteSection(session.record.cloudPanel, domain, "backups"),
      getBackupSchedule(domain),
      getOffsiteDestination(domain),
      listOffsiteBackups(domain).catch(() => []),
    ]);
    return (
      <div className="w-full space-y-5">
        <PageHeader as="h2"
          title="Backups"
          description={descriptions.backups}
        />
        <BackupsManager
          domain={domain}
          initialData={{
            ...(backups as BackupsData),
            retention: schedule.retention,
            schedule,
            offsite: { destination, items: offsiteItems },
          }}
          canWrite={canWrite}
        />
      </div>
    );
  }
  if (section === "domains") {
    return (
      <div className="w-full space-y-5">
        <PageHeader as="h2"
          title="Domains"
          description={descriptions.domains}
        />
        <DomainsManager domain={domain} canWrite={canWrite} />
      </div>
    );
  }
  if (section === "actions") {
    const [actionsResult] = await Promise.allSettled([
      cloudPanel.getSiteSection(session.record.cloudPanel, domain, "actions"),
    ]);
    return (
      <div className="w-full space-y-7">
        <PageHeader as="h2"
          title="Operations"
          description={descriptions.actions}
        />
        {actionsResult.status === "fulfilled" ? (
          <ActionsManager
            domain={domain}
            initialData={actionsResult.value as OperationsData}
            logsHref={`/sites/${encodeURIComponent(domain)}/logs`}
          />
        ) : (
          <SectionUnavailable name="deployment checks and actions" />
        )}
      </div>
    );
  }
  // Security and SSH/FTP are separate sections and use the generic manager.
  // The database manager (standalone phpMyAdmin on its own certified
  // subdomain) replaces links into CloudPanel's self-signed port-8443 portal.
  const [data, databaseManagerUrl] = await Promise.all([
    cloudPanel.getSiteSection(session.record.cloudPanel, domain, section),
    section === "databases" ? getDatabaseManagerUrl() : null,
  ]);
  if (section === "git") return <div className="w-full space-y-5"><PageHeader as="h2" title="Git & Deploy" description={descriptions.git} /><GitManager domain={domain} canWrite={canWrite} initialData={data as Parameters<typeof GitManager>[0]["initialData"]} /></div>;
  return (
    <div className="w-full space-y-5">
      <PageHeader as="h2"
        title={titles[section]}
        description={descriptions[section]}
      />
      <SiteSectionManager
        domain={domain}
        section={section}
        initialData={(data ?? {}) as Record<string, unknown>}
        databaseManagerUrl={databaseManagerUrl}
        canWrite={canWrite}
      />
    </div>
  );
}

function SectionUnavailable({ name }: { name: string }) {
  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-5 text-sm text-amber-900 shadow-card">
      <p className="font-bold">Could not load {name}</p>
      <p className="mt-1 text-amber-800">
        Other website sections remain available. Refresh this page after
        checking the server service.
      </p>
    </div>
  );
}
