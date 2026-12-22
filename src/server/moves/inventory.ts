import { arch } from "node:os";
import { z } from "zod";
import packageJson from "../../../package.json";
import type { PanelActor } from "@/server/auth/site-access";
import { accessibleSiteForActor } from "@/server/auth/site-access";
import { getBackupSchedule } from "@/server/backups/schedule";
import { getOffsiteDestination } from "@/server/backups/offsite";
import { AppError } from "@/server/cloudpanel/errors";
import { getDeployHooks } from "@/server/deploy/hooks";
import { getUptime } from "@/server/monitoring/store";
import { getSiteLabel } from "@/server/sites/site-labels";
import { getLinkedServiceMeta, getSiteMeta } from "@/server/sites/site-meta";
import { getSiteRootOverride } from "@/server/sites/site-root-overlay";
import type { RawOperationsData } from "@/types/operations";

const count = z.number().int().min(0).max(1_000_000);
const bytes = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const domain = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);

/**
 * What the old server tells the new one about a website. Names, counts and
 * sizes only: never a password, key, environment value or file content. Every
 * field comes from another server, so it is bounded and shown as plain text.
 */
export const moveInventorySchema = z.object({
  schema: z.literal(1),
  panelVersion: z.string().max(40),
  arch: z.string().max(20),
  domain,
  label: z.string().max(200).optional(),
  type: z.enum(["php", "nodejs", "static", "python", "reverse-proxy", "docker"]),
  runtimeVersion: z.string().max(40).optional(),
  siteUser: z.string().regex(/^[A-Za-z_][A-Za-z0-9._-]{1,63}$/),
  rootDirectory: z.string().max(1024),
  appPort: z.number().int().min(1).max(65535).optional(),
  reverseProxyUrl: z.string().max(2048).optional(),
  siteId: z.number().int().min(1).max(65535).optional(),
  category: z.string().max(40).optional(),
  aliases: z.array(domain).max(200),
  certificate: z.string().max(40).optional(),
  // The whole home folder, so backups and caches are included. Missing when
  // the storage scan could not measure it.
  homeBytes: bytes.optional(),
  databases: z
    .array(
      z.object({
        name: z.string().max(64),
        users: z.array(z.string().max(64)).max(50),
        bytes: bytes.optional(),
        remote: z.boolean(),
      }),
    )
    .max(200),
  cronJobs: count,
  extraUsers: count,
  endpoints: count,
  deployHooks: count,
  backupSchedule: z.boolean(),
  offsiteBackup: z.boolean(),
  uptimeCheck: z.boolean(),
  docker: z
    .object({
      ready: z.boolean(),
      project: z.enum(["existing", "new", "ambiguous", "unavailable"]),
      legacyRootful: z.boolean(),
      socketAccess: z.boolean(),
    })
    .optional(),
});

export type MoveInventory = z.infer<typeof moveInventorySchema>;

type DatabasesSection = {
  items?: {
    name: string;
    users?: string[];
    bytes?: number;
    exposure?: { status?: string };
  }[];
};

export async function buildMoveInventory(
  actor: PanelActor,
  requestedDomain: string,
): Promise<MoveInventory> {
  const { site, client } = await accessibleSiteForActor(actor, requestedDomain);
  const key = site.domain.toLowerCase();
  const meta = await getSiteMeta(key);
  if (meta?.parent)
    throw new AppError(
      "INVALID_REQUEST",
      `This is a project endpoint of ${meta.parent}. Move that website instead.`,
      409,
    );
  const docker = site.type === "docker";
  const [
    sections,
    operations,
    storage,
    label,
    root,
    endpoints,
    schedule,
    offsite,
    uptime,
    hooks,
  ] = await Promise.all([
    client.getSiteSections(actor.cloudPanel, site.domain, [
      "databases",
      "cron-jobs",
      "users",
    ]),
    docker
      ? client.getSiteSection(actor.cloudPanel, site.domain, "actions")
      : undefined,
    client.getServerStorage(actor.cloudPanel).catch(() => undefined),
    getSiteLabel(site.domain, site.id),
    getSiteRootOverride(site.domain),
    getLinkedServiceMeta(site.domain),
    getBackupSchedule(site.domain),
    getOffsiteDestination(site.domain),
    getUptime(site.domain),
    getDeployHooks(site.domain),
  ]);
  const databases = (sections.databases as DatabasesSection).items ?? [];
  const cron = sections["cron-jobs"] as { items?: unknown[] };
  const users = sections.users as { ssh?: unknown[]; ftp?: unknown[] };
  const compose = (operations as RawOperationsData | undefined)?.compose;
  const homeBytes = storage?.groups
    .find((group) => group.id === "site-users")
    ?.details.find((detail) => detail.label === site.siteUser)?.bytes;
  // Docker sites are proxies: the app port is the one in the upstream address.
  const upstream = docker
    ? /^https?:\/\/127\.0\.0\.1:(\d{1,5})(?:\/|$)/.exec(site.reverseProxyUrl ?? "")
    : null;
  const inventory = {
    schema: 1,
    panelVersion: packageJson.version,
    arch: arch(),
    domain: key,
    label: label || undefined,
    type: site.type,
    runtimeVersion: site.runtimeVersion || undefined,
    siteUser: site.siteUser,
    rootDirectory: root ?? site.rootDirectory ?? "",
    appPort: site.appPort ?? (upstream ? Number(upstream[1]) : undefined),
    reverseProxyUrl: site.reverseProxyUrl || undefined,
    siteId: meta?.id,
    category: meta?.category || undefined,
    aliases: (meta?.aliases ?? []).map((alias) => alias.toLowerCase()),
    certificate: site.certificate?.type,
    homeBytes,
    databases: databases.map((database) => ({
      name: database.name,
      users: database.users ?? [],
      bytes: database.bytes,
      remote: (database.exposure?.status ?? "private") !== "private",
    })),
    cronJobs: cron.items?.length ?? 0,
    extraUsers: (users.ssh?.length ?? 0) + (users.ftp?.length ?? 0),
    endpoints: Object.keys(endpoints).length,
    deployHooks: hooks.length,
    backupSchedule: schedule.enabled,
    offsiteBackup: Boolean(offsite),
    uptimeCheck: uptime.config.enabled,
    ...(docker
      ? {
          docker: {
            ready: compose?.rootless?.ready === true,
            project: compose?.projectIdentity?.status ?? "unavailable",
            legacyRootful:
              (operations as RawOperationsData).migration
                ?.legacyRootfulDetected === true,
            socketAccess: compose?.socketAccess?.authorized === true,
          },
        }
      : {}),
  };
  const parsed = moveInventorySchema.safeParse(inventory);
  if (!parsed.success)
    throw new AppError(
      "INVALID_REQUEST",
      `This website cannot be described for a move (${parsed.error.issues[0]?.path.join(".") || "details"}).`,
      409,
    );
  return parsed.data;
}
