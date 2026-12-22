import { z } from "zod";
import { WWW_CANONICAL_MODES } from "@/lib/www-canonical";
import { domainValue } from "@/schemas/sites";
import {
  exportOffsiteDestination,
  importOffsiteDestination,
  offsiteDestinationSchema,
} from "@/server/backups/offsite";
import {
  backupScheduleSchema,
  getBackupSchedule,
  saveBackupSchedule,
  type BackupScheduleInput,
} from "@/server/backups/schedule";
import {
  deployHooksSchema,
  getDeployHooks,
  setDeployHooks,
} from "@/server/deploy/hooks";
import {
  deploymentSettingsSchema,
  getStoredDeploymentSettings,
  setStoredDeploymentSettings,
} from "@/server/deploy/settings-store";
import {
  getUptime,
  saveUptime,
  uptimeConfigSchema,
} from "@/server/monitoring/store";
import {
  getUptimeHistory,
  importUptimeHistory,
} from "@/server/monitoring/uptime-history";
import { getAllSiteLabels, setSiteLabel } from "@/server/sites/site-labels";
import {
  allocateSiteId,
  categoryById,
  getLinkedServiceMeta,
  getSiteMeta,
  setSiteMeta,
  systemDomainFor,
  type SiteMeta,
} from "@/server/sites/site-meta";
import {
  getSiteRootOverride,
  setSiteRootOverride,
} from "@/server/sites/site-root-overlay";
import {
  getSiteTypeOverrides,
  setSiteTypeOverride,
} from "@/server/sites/site-type-overlay";
import type { PausedWork, ReceivedWebsite } from "./store";

// CloudPanel's own settings travel with the website itself, through root. This
// is the rest: what this panel stores about a website in its data folder.

const port = z.number().int().min(1).max(65535);
const metaSchema = z.object({
  id: port,
  category: z.string().max(40),
  aliases: z.array(domainValue).max(200),
  block: z.enum(["none", "error", "redirect"]),
  redirectTo: domainValue.optional(),
  // Root saves the records with PHP, which turns {} into [].
  wwwCanonical: z.preprocess(
    (value) => (Array.isArray(value) && !value.length ? undefined : value),
    z.record(z.enum(WWW_CANONICAL_MODES)).optional(),
  ),
  wwwRedirects: z.array(domainValue).max(200).optional(),
  parent: domainValue.optional(),
  serviceName: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/)
    .optional(),
  targetPort: port.optional(),
  pending: z.boolean().optional(),
});
const textSchema = z
  .string()
  .max(200)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));
const rootSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9._/-]*$/)
  .transform((value) => value.split("/").filter(Boolean).join("/"))
  .refine((value) => !value.split("/").some((part) => /^\.\.?$/.test(part)));

/** Each part of a website's records, with the name shown when it is refused. */
const parts = {
  meta: [metaSchema, "Its category and domains"],
  root: [rootSchema, "Its application folder"],
  docker: [z.literal(true), "Its type"],
  label: [textSchema, "Its label"],
  hooks: [deployHooksSchema, "Its deployment steps"],
  deployment: [
    deploymentSettingsSchema.omit({ hooks: true }),
    "Its deployment settings",
  ],
  schedule: [backupScheduleSchema, "Its backup schedule"],
  offsite: [
    offsiteDestinationSchema.extend({ folder: domainValue }),
    "Its off-site backup settings",
  ],
  uptime: [uptimeConfigSchema, "Its uptime check"],
  history: [
    z.object({ hours: z.array(z.unknown()), days: z.array(z.unknown()) }),
    "Its uptime history",
  ],
} as const;

type Records = {
  [Part in keyof typeof parts]?: z.output<(typeof parts)[Part][0]>;
};

const bundleSchema = z.object({
  version: z.literal(1),
  websites: z
    .array(z.object({ domain: domainValue }).passthrough())
    .min(1)
    .max(100),
  admins: z.array(z.string().max(160)).max(500).default([]),
});

function scheduleInput(value: BackupScheduleInput): BackupScheduleInput {
  const { enabled, frequency, hour, weekday, retention } = value;
  return {
    enabled,
    frequency,
    hour,
    retention,
    ...(weekday === undefined ? {} : { weekday }),
  };
}

/** Everything stored about a website and its project endpoints. */
export async function exportMoveRecords(
  requestedDomain: string,
  siteId: string,
  admins: string[] = [],
) {
  const domain = requestedDomain.toLowerCase();
  const endpoints = await getLinkedServiceMeta(domain);
  const [types, labels] = await Promise.all([
    getSiteTypeOverrides(),
    getAllSiteLabels(),
  ]);
  const websites = await Promise.all(
    [domain, ...Object.keys(endpoints)].map(async (name) => {
      const [meta, root, hooks, deployment, schedule, offsite, uptime, history] =
        await Promise.all([
          getSiteMeta(name),
          getSiteRootOverride(name),
          getDeployHooks(name),
          name === domain ? getStoredDeploymentSettings(name, siteId) : undefined,
          getBackupSchedule(name),
          exportOffsiteDestination(name),
          getUptime(name),
          getUptimeHistory(name),
        ]);
      return {
        domain: name,
        ...(meta ? { meta } : {}),
        ...(root === undefined ? {} : { root }),
        ...(types[name] === "docker" ? { docker: true } : {}),
        ...(labels[name]?.label ? { label: labels[name].label } : {}),
        ...(hooks.length ? { hooks } : {}),
        ...(deployment
          ? {
              deployment: {
                branch: deployment.branch,
                healthPath: deployment.healthPath,
                automationEnabled: deployment.automationEnabled,
              },
            }
          : {}),
        ...(schedule.lastRunAt || schedule.enabled
          ? { schedule: scheduleInput(schedule) }
          : {}),
        ...(offsite ? { offsite: { ...offsite, folder: offsite.folder ?? name } } : {}),
        ...(uptime.config.enabled ? { uptime: uptime.config } : {}),
        ...(history ? { history } : {}),
      };
    }),
  );
  return { version: 1 as const, websites, admins };
}

/** Reads one website's records; a part that is not valid is left out and named. */
function readRecords(record: Record<string, unknown>, problems: string[]) {
  const domain = String(record.domain);
  const result: Record<string, unknown> = {};
  for (const [name, [schema, label]] of Object.entries(parts)) {
    if (record[name] === undefined) continue;
    const parsed = schema.safeParse(record[name]);
    if (parsed.success) result[name] = parsed.data;
    else problems.push(`${domain}: ${label} could not be taken over. Set it again.`);
  }
  return result as Records;
}

export type ImportedWebsite = ReceivedWebsite & {
  siteId: string;
  /** Ports that had to change, as [old, new]. */
  ports: [number, number][];
};

/** Addresses of this server, for project endpoints that have no website yet. */
export type ImportTarget = {
  serverIp: string;
  baseDomain: string;
  usedPorts: number[];
  /** Panel users that came with the website. */
  panelUsers: string[];
};

function importedMeta(
  meta: SiteMeta,
  website: Pick<ReceivedWebsite, "oldDomain" | "domain" | "number" | "category">,
  parent: string | undefined,
): SiteMeta {
  const changed = website.domain !== website.oldDomain;
  // The old address goes on working through the old server.
  const aliases = [
    ...new Set([
      ...meta.aliases.filter((alias) => alias !== website.domain),
      ...(changed ? [website.oldDomain] : []),
    ]),
  ];
  const wwwCanonical = Object.fromEntries(
    Object.entries(meta.wwwCanonical ?? {}).filter(([name]) =>
      aliases.includes(name),
    ),
  );
  return {
    id: website.number ?? meta.id,
    category:
      categoryById(website.category ?? meta.category)?.id ?? "reserved",
    aliases,
    block: meta.block,
    ...(meta.redirectTo && aliases.includes(meta.redirectTo)
      ? { redirectTo: meta.redirectTo }
      : {}),
    ...(Object.keys(wwwCanonical).length ? { wwwCanonical } : {}),
    ...(meta.wwwRedirects?.length ? { wwwRedirects: meta.wwwRedirects } : {}),
    ...(parent
      ? {
          parent,
          ...(meta.serviceName ? { serviceName: meta.serviceName } : {}),
          ...(meta.targetPort ? { targetPort: meta.targetPort } : {}),
        }
      : {}),
  };
}

/**
 * Saves the old panel's records of websites that moved here. They come from
 * another server, so every part is checked like a form of this panel.
 */
export async function importMoveRecords(
  submitted: unknown,
  websites: ImportedWebsite[],
  target: ImportTarget,
) {
  const problems: string[] = [];
  const again: string[] = [];
  const bundle = bundleSchema.safeParse(submitted);
  if (!bundle.success)
    return {
      problems: [
        "Panelavo's own settings of the website could not be read. Set its category, domains, backups and deployment again.",
      ],
      again,
    };
  const attempt = async (what: string, save: () => Promise<unknown>) => {
    try {
      await save();
    } catch {
      problems.push(`${what} could not be saved. Set it again.`);
    }
  };
  const find = (oldDomain: string) =>
    websites.find((website) => website.oldDomain === oldDomain);

  for (const raw of bundle.data.websites) {
    const website = find(raw.domain);
    const records = readRecords(raw, problems);
    const { meta } = records;
    const parent = meta?.parent ? find(meta.parent)?.domain : undefined;
    if (!website) {
      // A project endpoint that only reserved its port has no website yet.
      if (meta?.pending && parent)
        await attempt(`The project endpoint ${meta.serviceName ?? ""}`, async () => {
          if (!target.serverIp || !target.baseDomain)
            throw new Error("This server has no address for it yet.");
          // The website may have moved here before and gone back.
          const known = Object.entries(await getLinkedServiceMeta(parent)).find(
            ([, entry]) =>
              entry.pending && entry.serviceName === meta.serviceName,
          );
          const { id, category } = known
            ? { id: known[1].id, category: { id: known[1].category } }
            : await allocateSiteId(
                categoryById(meta.category)?.id ?? "reserved",
                target.usedPorts,
              );
          const unchanged = { oldDomain: "", domain: "" };
          await setSiteMeta(
            known?.[0] ??
              systemDomainFor(id, target.serverIp, target.baseDomain),
            {
              ...importedMeta(
                meta,
                { ...unchanged, number: id, category: category.id },
                parent,
              ),
              pending: true,
            },
          );
        });
      continue;
    }
    const { domain, siteId } = website;
    if (meta) {
      const value = importedMeta(meta, website, parent);
      const port = website.ports.find(([old]) => old === value.targetPort);
      if (port) value.targetPort = port[1];
      await attempt(`The domains of ${domain}`, () => setSiteMeta(domain, value));
    }
    if (domain !== website.oldDomain)
      again.push(
        `${website.oldDomain} is the address of the old server. It works as long as that server forwards visitors. Remove it from ${domain} under Domains before you delete the old server.`,
      );
    if (records.root !== undefined)
      await attempt(`The application folder of ${domain}`, () =>
        setSiteRootOverride(domain, records.root!),
      );
    if (records.docker)
      await attempt(`The type of ${domain}`, () =>
        setSiteTypeOverride(domain, "docker"),
      );
    if (records.label)
      await attempt(`The label of ${domain}`, () =>
        setSiteLabel(domain, siteId, records.label!),
      );
    if (records.hooks)
      await attempt(`The deployment steps of ${domain}`, () =>
        setDeployHooks(domain, records.hooks),
      );
    if (records.deployment)
      await attempt(`The deployment settings of ${domain}`, () =>
        setStoredDeploymentSettings(domain, { ...records.deployment!, siteId }),
      );
    if (records.offsite) {
      const { folder, ...destination } = records.offsite;
      await attempt(`The off-site backup of ${domain}`, () =>
        importOffsiteDestination(domain, destination, folder),
      );
    }
    if (records.history)
      await attempt(`The uptime history of ${domain}`, () =>
        importUptimeHistory(domain, records.history),
      );
    if (records.uptime)
      await attempt(`The uptime check of ${domain}`, () =>
        saveUptime(domain, records.uptime!),
      );
    if (records.schedule)
      await attempt(`The backup schedule of ${domain}`, () =>
        saveBackupSchedule(domain, records.schedule!),
      );
  }
  for (const website of websites)
    if (!bundle.data.websites.some((raw) => raw.domain === website.oldDomain))
      problems.push(
        `${website.domain}: Panelavo's settings were not sent. Set its category and domains again.`,
      );
  for (const name of bundle.data.admins)
    if (target.panelUsers.includes(name))
      again.push(
        `${name} could create websites on the old server. Give that role again under Users if it should stay so.`,
      );
  return { problems, again };
}

/** Turns scheduled work off for a website that does not run here any more. */
export async function pauseWebsiteWork(domain: string): Promise<PausedWork> {
  const [schedule, uptime] = await Promise.all([
    getBackupSchedule(domain),
    getUptime(domain),
  ]);
  if (schedule.enabled)
    await saveBackupSchedule(domain, {
      ...scheduleInput(schedule),
      enabled: false,
    });
  if (uptime.config.enabled)
    await saveUptime(domain, { ...uptime.config, enabled: false });
  return {
    ...(schedule.enabled ? { backups: true as const } : {}),
    ...(uptime.config.enabled ? { uptime: true as const } : {}),
  };
}

export async function resumeWebsiteWork(domain: string, paused: PausedWork) {
  if (paused.backups)
    await saveBackupSchedule(domain, {
      ...scheduleInput(await getBackupSchedule(domain)),
      enabled: true,
    });
  if (paused.uptime)
    await saveUptime(domain, {
      ...(await getUptime(domain)).config,
      enabled: true,
    });
}
