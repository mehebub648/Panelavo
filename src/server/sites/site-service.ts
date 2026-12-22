import { withNewPairPreferences } from "@/lib/www-canonical";
import { recordActivity, withActivity } from "@/server/activity/site-activity";
import type { PanelActor } from "@/server/auth/site-access";
import { writableSiteForActor } from "@/server/auth/site-access";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { getAllUptimeStates, type UptimeState } from "@/server/monitoring/store";
import { checkOldCopy, isGeneratedName } from "@/server/moves/old-copy";
import { autoDeleteDns } from "@/server/network/auto-dns";
import { getServerPublicIp } from "@/server/network/server-ip";
import { getBaseDomain } from "@/server/settings/store";
import { secureCreatedSite } from "@/server/sites/initial-site-ssl";
import {
  getLabelsForSites,
  getSiteLabel,
  removeSiteLabel,
  setSiteLabel,
} from "@/server/sites/site-labels";
import {
  allocateSiteId,
  getAllSiteMeta,
  getLinkedServiceMeta,
  getSiteMeta,
  nextFreeId,
  removeSiteMeta,
  setSiteMeta,
  siteUserForId,
  SITE_CATEGORIES,
  systemDomainFor,
} from "@/server/sites/site-meta";
import {
  getSiteRootOverride,
  setSiteRootOverride,
} from "@/server/sites/site-root-overlay";
import {
  localSiteProxyUrl,
  managedApplicationPort,
  managedSiteIdForApplicationPort,
  managedSiteIdsForExistingApplicationPort,
} from "@/lib/site-url";
import type { ValidCreateSiteInput } from "@/schemas/sites";
import type { z } from "zod";
import { updateSiteSchema } from "@/schemas/sites";
import type { CreateSiteInput } from "@/types/cloudpanel";

export type ValidUpdateSiteInput = z.infer<typeof updateSiteSchema>;

function assertCreateAccess(actor: PanelActor) {
  if (!actor.user.canCreateSites)
    throw new AppError(
      "FORBIDDEN",
      "You do not have permission to create websites.",
      403,
    );
}

export async function listManagedSites(actor: PanelActor) {
  const sites = await getCloudPanelClient().listSites(actor.cloudPanel);
  const [meta, uptime, labels] = await Promise.all([
    getAllSiteMeta(),
    getAllUptimeStates(),
    getLabelsForSites(sites),
  ]);
  return sites.map((site) => {
    const siteMeta = meta[site.domain.toLowerCase()];
    const categoryIndex = SITE_CATEGORIES.findIndex(
      (item) => item.id === siteMeta?.category,
    );
    const category =
      categoryIndex >= 0 ? SITE_CATEGORIES[categoryIndex] : undefined;
    return {
      ...site,
      label: labels[site.domain.toLowerCase()],
      category: category?.id ?? "uncategorized",
      categoryLabel: category?.label ?? "Uncategorized",
      categoryOrder:
        categoryIndex >= 0 ? categoryIndex : SITE_CATEGORIES.length,
      ...(siteMeta ? { meta: siteMeta } : {}),
      // Websites without uptime checks have no state.
      uptime: uptime[site.domain.toLowerCase()] as UptimeState | undefined,
    };
  });
}

export async function getManagedSite(actor: PanelActor, domain: string) {
  const normalized = domain.toLowerCase();
  const site = (await listManagedSites(actor)).find(
    (candidate) => candidate.domain.toLowerCase() === normalized,
  );
  if (!site) throw new AppError("SITE_NOT_FOUND", "Website not found.", 404);
  return {
    ...site,
    applicationRootDirectory:
      (await getSiteRootOverride(site.domain)) ?? site.rootDirectory,
  };
}

export async function getSiteCreationDetails(actor: PanelActor) {
  assertCreateAccess(actor);
  const client = getCloudPanelClient();
  const [options, baseDomain, serverIp, meta, sites] = await Promise.all([
    client.getSiteCreationOptions(actor.cloudPanel),
    getBaseDomain(),
    getServerPublicIp(),
    getAllSiteMeta(),
    client.listSites(actor.cloudPanel).catch(() => []),
  ]);
  const reserved = [
    ...Object.values(meta).map((item) => item.id),
    ...sites.flatMap((site) =>
      typeof site.appPort === "number"
        ? managedSiteIdsForExistingApplicationPort(site.appPort)
        : [],
    ),
    ...options.reservedPorts.flatMap((port) => {
      const siteId = managedSiteIdForApplicationPort(port);
      return siteId === null ? [] : [siteId];
    }),
  ];
  return {
    options,
    baseDomain,
    serverIp,
    categories: SITE_CATEGORIES.map((category) => ({
      ...category,
      nextId: nextFreeId(category, reserved),
    })),
  };
}

async function createManagedSiteNow(
  actor: PanelActor,
  input: ValidCreateSiteInput,
  options: { serverIp?: string } = {},
) {
  assertCreateAccess(actor);
  const { getSystemStatus } = await import("@/server/network/system-status");
  const status = await getSystemStatus({ refresh: true });
  if (!status.ready)
    throw new AppError("INVALID_REQUEST", "Generated website addresses are not ready. Check address setup before creating a website. Existing websites have not been changed.", 409);
  const baseDomain = await getBaseDomain();
  if (!baseDomain)
    throw new AppError(
      "INVALID_REQUEST",
      "No base domain is configured. Set one on the panel Settings page first.",
      409,
    );
  const serverIp = options.serverIp || (await getServerPublicIp());
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(serverIp))
    throw new AppError(
      "INVALID_REQUEST",
      "The server's public IPv4 address could not be detected. Set SERVER_PUBLIC_IP.",
      503,
    );

  const client = getCloudPanelClient();
  const [existingSites, creationOptions] = await Promise.all([
    client.listSites(actor.cloudPanel),
    client.getSiteCreationOptions(actor.cloudPanel),
  ]);
  const reservedIds = [
    ...existingSites.flatMap((site) =>
      typeof site.appPort === "number"
        ? managedSiteIdsForExistingApplicationPort(site.appPort)
        : [],
    ),
    ...creationOptions.reservedPorts.flatMap((port) => {
      const siteId = managedSiteIdForApplicationPort(port);
      return siteId === null ? [] : [siteId];
    }),
  ];
  const { id, category } = await allocateSiteId(input.category, reservedIds);
  const appPort = managedApplicationPort(id)!;
  const domain = systemDomainFor(id, serverIp, baseDomain);
  const siteUser = siteUserForId(id);
  const aliases = Array.from(
    new Set(input.aliases.filter((alias) => alias !== domain)),
  );
  const shared = {
    domain,
    siteUser,
    siteUserPassword: input.siteUserPassword,
  };
  const createInput: CreateSiteInput =
    input.type === "php"
      ? {
          type: "php",
          ...shared,
          phpVersion: input.phpVersion,
          vhostTemplate: input.vhostTemplate,
        }
      : input.type === "nodejs"
        ? {
            type: "nodejs",
            ...shared,
            nodeVersion: input.nodeVersion,
            appPort,
          }
        : input.type === "python"
          ? {
              type: "python",
              ...shared,
              pythonVersion: input.pythonVersion,
              appPort,
            }
          : input.type === "reverse-proxy"
            ? {
                type: "reverse-proxy",
                ...shared,
                reverseProxyUrl: input.reverseProxyUrl || localSiteProxyUrl(id),
              }
            : input.type === "docker"
              ? { type: "docker", ...shared, appPort }
              : { type: "static", ...shared };

  const site = await client.createSite(actor.cloudPanel, createInput);
  const warnings: string[] = [];
  let servedAliases: string[] = [];
  try {
    if (actor.user.panelRole === "admin")
      await client.assignSite(actor.cloudPanel, domain);
    await setSiteMeta(domain, {
      id,
      category: category.id,
      aliases: [],
      block: "none",
    });
    await setSiteLabel(domain, site.id, input.label ?? "");
  } catch (error) {
    await client.deleteSite(actor.cloudPanel, domain).catch(() => undefined);
    await removeSiteMeta(domain).catch(() => undefined);
    await removeSiteLabel(domain).catch(() => undefined);
    throw error;
  }

  const wwwCanonical = withNewPairPreferences(
    [],
    aliases,
    undefined,
    input.preferredAddress,
  );
  let servedCanonical: typeof wwwCanonical;
  if (aliases.length) {
    try {
      await client.manageSiteSection(actor.cloudPanel, domain, "domains", {
        action: "sync",
        systemDomain: domain,
        aliases,
        block: "none",
        ...(wwwCanonical ? { wwwCanonical } : {}),
      });
      await setSiteMeta(domain, {
        id,
        category: category.id,
        aliases,
        block: "none",
        ...(wwwCanonical ? { wwwCanonical } : {}),
      });
      servedAliases = aliases;
      servedCanonical = wwwCanonical;
    } catch {
      await client
        .manageSiteSection(actor.cloudPanel, domain, "domains", {
          action: "sync",
          systemDomain: domain,
          aliases: [],
          block: "none",
        })
        .catch(() => undefined);
      warnings.push(
        "Website was created, but your domains could not be attached. Open the Domains tab and add them again.",
      );
    }
  }
  warnings.push(
    ...(await secureCreatedSite(actor.cloudPanel, {
      userId: actor.user.id,
      systemDomain: domain,
      aliases: servedAliases,
      serverIp,
    })),
  );

  return {
    site: {
      ...site,
      label: input.label || undefined,
      category: category.id,
      categoryLabel: category.label,
      categoryOrder: SITE_CATEGORIES.findIndex(
        (item) => item.id === category.id,
      ),
      meta: {
        id,
        category: category.id,
        aliases: servedAliases,
        block: "none",
        ...(servedCanonical ? { wwwCanonical: servedCanonical } : {}),
      },
    },
    warnings,
    ...(input.type === "nodejs" ||
    input.type === "python" ||
    input.type === "docker"
      ? {
          applicationPortGuidance: `Application port ${appPort} matches site id ${id}. ${input.type === "docker" ? "Publish your container's HTTP port on host" : "Bind your application to"} 127.0.0.1:${appPort}; this is the CloudPanel proxy port. Adapt the application to this assigned port unless an advanced custom upstream is required.`,
        }
      : {}),
  };
}

async function updateManagedSiteNow(
  actor: PanelActor,
  domain: string,
  input: ValidUpdateSiteInput,
) {
  const { client, site: accessibleSite } = await writableSiteForActor(
    actor,
    domain,
  );
  const {
    applicationRootDirectory,
    servingDirectory,
    rootDirectory: legacyServingDirectory,
    label,
    ...otherSettings
  } = input;
  const meta = await getSiteMeta(domain);
  if (meta?.parent && input.reverseProxyUrl !== undefined)
    throw new AppError(
      "INVALID_REQUEST",
      "Change a project endpoint through the parent project's endpoint controls so ownership, health checks, and rollback remain enforced.",
      409,
    );
  const upstreamSettings = {
    ...otherSettings,
    applicationRootDirectory,
    rootDirectory: servingDirectory ?? legacyServingDirectory,
  };
  const site = Object.values(upstreamSettings).some(
    (value) => value !== undefined,
  )
    ? await client.updateSite(actor.cloudPanel, domain, upstreamSettings)
    : accessibleSite;
  if (applicationRootDirectory !== undefined)
    await setSiteRootOverride(domain, applicationRootDirectory);
  if (label !== undefined) await setSiteLabel(domain, site.id, label);
  return {
    site: {
      ...site,
      label:
        label !== undefined
          ? label || undefined
          : await getSiteLabel(domain, site.id),
      applicationRootDirectory:
        applicationRootDirectory ??
        (await getSiteRootOverride(domain)) ??
        site.rootDirectory,
    },
    meta: await getSiteMeta(domain),
  };
}

async function deleteManagedSiteNow(
  actor: PanelActor,
  domain: string,
  options: { serverIp?: string } = {},
) {
  const { client } = await writableSiteForActor(actor, domain);
  const meta = await getSiteMeta(domain);
  const services = await getLinkedServiceMeta(domain);
  const serviceNames = Object.values(services).map(
    (service) => service.serviceName ?? "service",
  );
  if (serviceNames.length)
    throw new AppError(
      "INVALID_REQUEST",
      `This website still has project endpoints (${serviceNames.join(", ")}). Delete them first.`,
      409,
    );

  const names = [domain, ...(meta?.aliases ?? [])];
  const address = async () => options.serverIp || (await getServerPublicIp());
  const movedAway = await checkOldCopy(actor, domain, names, address);

  // The CloudPanel client clears the site's local state after deleting it.
  await client.deleteSite(actor.cloudPanel, domain);

  void (async () => {
    try {
      const serverIp = await address();
      // The website lives on elsewhere, so only this server's own names go.
      for (const name of names)
        if (!movedAway || isGeneratedName(name, serverIp))
          await autoDeleteDns(actor.user.id, name, serverIp);
    } catch (error: unknown) {
      console.error("Auto DNS delete failed on site removal:", error);
    }
  })();
  return { deleted: true };
}

// Website lifecycle, recorded in the activity log for every surface (browser, API, AI).
export async function createManagedSite(
  actor: PanelActor,
  input: ValidCreateSiteInput,
  options: { serverIp?: string } = {},
) {
  const kind = String((input as { type?: unknown }).type ?? "");
  try {
    const result = await createManagedSiteNow(actor, input, options);
    await recordActivity(actor, result.site.domain, { kind: "websites", action: "sites.create", summary: `Created the ${kind ? `${kind} ` : ""}website ${result.site.domain}` }, "success");
    return result;
  } catch (error) {
    await recordActivity(actor, null, { kind: "websites", action: "sites.create", summary: `Could not create a ${kind ? `${kind} ` : ""}website` }, "failure", error);
    throw error;
  }
}

export function updateManagedSite(
  actor: PanelActor,
  domain: string,
  input: ValidUpdateSiteInput,
) {
  const changed = Object.entries(input).filter(([, value]) => value !== undefined).map(([key]) => key);
  return withActivity(
    actor,
    domain,
    { kind: "websites", action: "sites.update", summary: `Changed website settings${changed.length ? `: ${changed.join(", ")}` : ""}`.slice(0, 300) },
    () => updateManagedSiteNow(actor, domain, input),
  );
}

export function deleteManagedSite(
  actor: PanelActor,
  domain: string,
  options: { serverIp?: string } = {},
) {
  return withActivity(
    actor,
    domain,
    { kind: "websites", action: "sites.delete", summary: `Deleted the website ${domain}` },
    () => deleteManagedSiteNow(actor, domain, options),
  );
}
