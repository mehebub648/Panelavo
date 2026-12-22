import { z } from "zod";
import { describeDomainOperation, withActivity } from "@/server/activity/site-activity";
import { isApexDomain } from "@/lib/domains";
import {
  WWW_CANONICAL_MODES,
  effectiveWwwCanonical,
  preferredHost,
  withNewPairPreferences,
} from "@/lib/www-canonical";
import { domainValue } from "@/schemas/sites";
import type { PanelActor } from "@/server/auth/site-access";
import {
  accessibleDomainTargetForActor,
  accessibleSiteForActor,
  writableSiteForActor,
} from "@/server/auth/site-access";
import { pointDns, pointDnsError } from "@/server/cloudflare/point-dns";
import { getZones } from "@/server/cloudflare/store";
import { AppError } from "@/server/cloudpanel/errors";
import { withForwardedNames } from "@/server/moves/forwarded";
import { resolveDnsOriginStatus } from "@/server/network/dns-origin";
import { systemDomainUrlWarning } from "@/server/sites/canonical-url-check";
import {
  certificateAlreadyCovers,
  issueSiteSsl,
  planSiteSsl,
} from "@/server/sites/ensure-ssl";
import {
  getSiteMeta,
  setSiteMeta,
  type SiteMeta,
} from "@/server/sites/site-meta";

export const siteDomainActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("add-alias"),
      domain: domainValue,
      includeWww: z.boolean().optional(),
      preferredAddress: z.enum(WWW_CANONICAL_MODES).optional(),
    })
    .strict(),
  z.object({ action: z.literal("remove-alias"), domain: domainValue }).strict(),
  z
    .object({
      action: z.literal("set-www-redirect"),
      domain: domainValue,
      enabled: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("set-www-canonical"),
      domain: domainValue,
      mode: z.enum(WWW_CANONICAL_MODES),
    })
    .strict(),
  z
    .object({
      action: z.literal("set-block"),
      block: z.enum(["none", "error", "redirect"]),
      redirectTo: domainValue.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("issue-ssl"),
      // The website's address, ten added ones and those it had before it moved.
      domains: z.array(domainValue).max(21),
    })
    .strict(),
  z.object({ action: z.literal("ensure-ssl") }).strict(),
]);

export const pointSiteDnsSchema = z
  .object({
    credentialId: z.string().min(1).max(128),
    zoneId: z.string().min(1).max(128),
    replace: z.boolean().optional(),
    proxied: z.boolean().optional(),
  })
  .strict();

export type SiteDomainAction = z.infer<typeof siteDomainActionSchema>;
export type PointSiteDnsInput = z.infer<typeof pointSiteDnsSchema>;

async function syncVhost(actor: PanelActor, domain: string, meta: SiteMeta) {
  const wwwCanonical = effectiveWwwCanonical(meta);
  await writableSiteForActor(actor, domain).then(({ client }) =>
    client.manageSiteSection(actor.cloudPanel, domain, "domains", {
      action: "sync",
      systemDomain: domain,
      aliases: meta.aliases,
      block: meta.aliases.length ? meta.block : "none",
      // Send the system domain straight to the preferred address: one hop.
      redirectTo: meta.redirectTo
        ? preferredHost(meta.redirectTo, wwwCanonical)
        : undefined,
      wwwRedirects: meta.wwwRedirects ?? [],
      wwwCanonical,
    }),
  );
}

async function pushCanonicalWarning(
  warnings: string[],
  domain: string,
  meta: SiteMeta,
  alias: string,
) {
  const warning = await systemDomainUrlWarning(
    preferredHost(alias, effectiveWwwCanonical(meta)),
    domain,
  );
  if (warning) warnings.push(warning);
}

export async function getSiteDomainsForActor(
  actor: PanelActor,
  requestedDomain: string,
  serverIp: string,
) {
  const { site } = await accessibleSiteForActor(actor, requestedDomain);
  const domain = site.domain;
  const meta = await getSiteMeta(domain);
  const dns = await resolveDnsOriginStatus(
    actor.user.id,
    [domain, ...(meta?.aliases ?? [])],
    serverIp,
  );
  return { meta, serverIp, dns };
}

// Domain changes read the site's metadata, rewrite the vhost and store the
// metadata again. Two at once on one site would lose one change, so they run
// one after another per site. The map lives on globalThis because Next.js
// loads this module more than once.
const domainQueues: Map<string, Promise<unknown>> = ((
  globalThis as { __panelavoDomainQueues?: Map<string, Promise<unknown>> }
).__panelavoDomainQueues ??= new Map());

export function manageSiteDomainsForActor(
  actor: PanelActor,
  requestedDomain: string,
  submitted: unknown,
  serverIp: string,
) {
  const key = requestedDomain.toLowerCase();
  const previous = domainQueues.get(key) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() =>
      withActivity(actor, key, describeDomainOperation(submitted), () =>
        manageSiteDomains(actor, requestedDomain, submitted, serverIp),
      ),
    );
  const settled = run.catch(() => undefined);
  domainQueues.set(key, settled);
  void settled.then(() => {
    if (domainQueues.get(key) === settled) domainQueues.delete(key);
  });
  return run;
}

async function manageSiteDomains(
  actor: PanelActor,
  requestedDomain: string,
  submitted: unknown,
  serverIp: string,
) {
  const { site } = await writableSiteForActor(actor, requestedDomain);
  const domain = site.domain;
  const input = siteDomainActionSchema.parse(submitted);
  const stored = await getSiteMeta(domain);
  // A site created outside the panel still has its CloudPanel domain, so it can
  // get a certificate for that domain; alias and block changes need metadata.
  const certificateOnly =
    input.action === "issue-ssl" || input.action === "ensure-ssl";
  if (!stored && !certificateOnly)
    throw new AppError(
      "INVALID_REQUEST",
      "This website was created outside the panel and has no domain metadata.",
      409,
    );
  const meta: SiteMeta = stored ?? {
    id: 0,
    category: "",
    aliases: [],
    block: "none",
  };
  const warnings: string[] = [];

  if (input.action === "add-alias") {
    if (input.domain === domain)
      throw new AppError(
        "INVALID_REQUEST",
        "The system domain is already served.",
        400,
      );
    const includeWww =
      !input.domain.startsWith("www.") &&
      (input.includeWww ?? isApexDomain(input.domain));
    const additions = [
      input.domain,
      ...(includeWww ? [`www.${input.domain}`] : []),
    ].filter((name) => name !== domain && !meta.aliases.includes(name));
    if (meta.aliases.length + additions.length > 10)
      throw new AppError(
        "INVALID_REQUEST",
        "A website can have no more than 10 additional domains.",
        400,
      );
    const previous = [...meta.aliases];
    meta.aliases.push(...additions);
    // A newly formed bare/www pair prefers the bare domain unless the request
    // says otherwise; a pair that already has a preference keeps it.
    const wwwCanonical = withNewPairPreferences(
      previous,
      meta.aliases,
      meta.wwwCanonical,
      input.preferredAddress,
    );
    if (wwwCanonical) meta.wwwCanonical = wwwCanonical;
    await syncVhost(actor, domain, meta);
    await setSiteMeta(domain, meta);

    const plan = await planSiteSsl({
      userId: actor.user.id,
      systemDomain: domain,
      aliases: meta.aliases,
      serverIp,
      autoPoint: true,
    });
    warnings.push(...plan.warnings);
    try {
      await issueSiteSsl(actor.cloudPanel, domain, plan.san);
    } catch (error) {
      console.error(`Let's Encrypt issuance failed for ${domain}:`, error);
      warnings.push(
        'The domain is attached, but HTTPS could not be updated. Fix any DNS warning, then use "Configure DNS & HTTPS" to retry.',
      );
    }
    await pushCanonicalWarning(warnings, domain, meta, input.domain);
  } else if (input.action === "remove-alias") {
    if (!meta.aliases.includes(input.domain))
      throw new AppError(
        "INVALID_REQUEST",
        "That domain is not an alias of this website.",
        400,
      );
    meta.aliases = meta.aliases.filter((alias) => alias !== input.domain);
    meta.wwwRedirects = (meta.wwwRedirects ?? []).filter(
      (name) =>
        meta.aliases.includes(name) && meta.aliases.includes(`www.${name}`),
    );
    meta.wwwCanonical = Object.fromEntries(
      Object.entries(meta.wwwCanonical ?? {}).filter(
        ([name]) =>
          meta.aliases.includes(name) && meta.aliases.includes(`www.${name}`),
      ),
    );
    if (meta.redirectTo === input.domain) {
      meta.redirectTo = meta.aliases[0];
      if (meta.block === "redirect" && !meta.redirectTo) meta.block = "none";
    }
    await syncVhost(actor, domain, meta);
    await setSiteMeta(domain, meta);
  } else if (input.action === "set-www-redirect") {
    if (
      input.domain.startsWith("www.") ||
      !meta.aliases.includes(input.domain) ||
      !meta.aliases.includes(`www.${input.domain}`)
    )
      throw new AppError(
        "INVALID_REQUEST",
        "Add both the bare domain and its www domain before changing this setting.",
        400,
      );
    const redirects = new Set(meta.wwwRedirects ?? []);
    if (input.enabled) redirects.add(input.domain);
    else redirects.delete(input.domain);
    meta.wwwRedirects = Array.from(redirects);
    meta.wwwCanonical = {
      ...(meta.wwwCanonical ?? {}),
      [input.domain]: input.enabled ? "www" : "both",
    };
    await syncVhost(actor, domain, meta);
    await setSiteMeta(domain, meta);
  } else if (input.action === "set-www-canonical") {
    if (
      input.domain.startsWith("www.") ||
      !meta.aliases.includes(input.domain) ||
      !meta.aliases.includes(`www.${input.domain}`)
    )
      throw new AppError(
        "INVALID_REQUEST",
        "Add both the bare domain and its www domain before choosing a preferred address.",
        400,
      );
    meta.wwwCanonical = {
      ...(meta.wwwCanonical ?? {}),
      [input.domain]: input.mode,
    };
    const redirects = new Set(meta.wwwRedirects ?? []);
    if (input.mode === "www") redirects.add(input.domain);
    else redirects.delete(input.domain);
    meta.wwwRedirects = Array.from(redirects);
    await syncVhost(actor, domain, meta);
    await setSiteMeta(domain, meta);
    await pushCanonicalWarning(warnings, domain, meta, input.domain);
  } else if (input.action === "set-block") {
    if (input.block !== "none" && !meta.aliases.length)
      throw new AppError(
        "INVALID_REQUEST",
        "Add at least one of your own domains before blocking the system domain.",
        400,
      );
    meta.block = input.block;
    meta.redirectTo =
      input.block === "redirect"
        ? input.redirectTo && meta.aliases.includes(input.redirectTo)
          ? input.redirectTo
          : meta.aliases[0]
        : undefined;
    await syncVhost(actor, domain, meta);
    await setSiteMeta(domain, meta);
  } else if (input.action === "issue-ssl") {
    const allowed = new Set([domain, ...meta.aliases]);
    const requested = input.domains.filter((name) => allowed.has(name));
    if (!requested.length)
      throw new AppError(
        "INVALID_REQUEST",
        "Select at least one domain of this website.",
        400,
      );
    const san = Array.from(
      new Set(requested.filter((name) => name !== domain)),
    );
    const statuses = await withForwardedNames(
      domain,
      await resolveDnsOriginStatus(
        actor.user.id,
        Array.from(new Set([domain, ...san])),
        serverIp,
      ),
    );
    const failing = statuses.find((status) => !status.pointed);
    if (failing && !failing.providerError && failing.name === domain && !requested.includes(domain))
      throw new AppError(
        "INVALID_REQUEST",
        `CloudPanel always includes the website's primary domain (${domain}) in its certificate, so it must also publicly reach this server (${serverIp}), even when only other domains are selected.`,
        409,
      );
    if (failing)
      throw new AppError(
        "INVALID_REQUEST",
        failing.providerError
          ? `${failing.name}: ${failing.providerError} Retry when Cloudflare is available.`
          : `${failing.name} must publicly reach this server (${serverIp}) before a certificate can be issued.`,
        409,
      );
    await issueSiteSsl(actor.cloudPanel, domain, san);
  } else {
    const plan = await planSiteSsl({
      userId: actor.user.id,
      systemDomain: domain,
      aliases: meta.aliases,
      serverIp,
      autoPoint: true,
    });
    warnings.push(...plan.warnings);
    const desired = [domain, ...plan.san];
    if (await certificateAlreadyCovers(actor.cloudPanel, domain, desired)) {
      warnings.push(
        "The installed certificate already covers every domain that points here.",
      );
    } else {
      await issueSiteSsl(actor.cloudPanel, domain, plan.san);
    }
    const [first] = meta.aliases;
    if (first && stored) await pushCanonicalWarning(warnings, domain, meta, first);
  }

  const dns = await resolveDnsOriginStatus(
    actor.user.id,
    [domain, ...meta.aliases],
    serverIp,
  );
  return {
    meta: await getSiteMeta(domain),
    serverIp,
    dns,
    warnings,
  };
}

export async function getSiteDnsForActor(
  actor: PanelActor,
  requestedDomain: string,
  serverIp: string,
) {
  const { target } = await accessibleDomainTargetForActor(
    actor,
    requestedDomain,
  );
  const [status] = await resolveDnsOriginStatus(
    actor.user.id,
    [target],
    serverIp,
  );

  let matchZone: Awaited<ReturnType<typeof getZones>>["zones"][number] | null =
    null;
  try {
    const { zones } = await getZones(actor.user.id);
    matchZone =
      zones.find(
        (zone) => target === zone.name || target.endsWith(`.${zone.name}`),
      ) ?? null;
  } catch {
    // A missing Cloudflare connection does not prevent public DNS inspection.
  }

  return {
    ...status,
    serverIp,
    zoneId: matchZone?.id ?? null,
    credentialId: matchZone?.credentialId ?? null,
  };
}

export async function pointSiteDnsForActor(
  actor: PanelActor,
  requestedDomain: string,
  submitted: unknown,
  serverIp: string,
) {
  const { target, site } = await accessibleDomainTargetForActor(
    actor,
    requestedDomain,
    { write: true },
  );
  const input = pointSiteDnsSchema.parse(submitted);
  return withActivity(
    actor,
    site?.domain ?? target,
    { kind: "domains", action: "domains.point-dns", summary: `Pointed the DNS of ${target} to this server` },
    () => pointSiteDnsTo(actor, target, input, serverIp),
  );
}

async function pointSiteDnsTo(
  actor: PanelActor,
  target: string,
  input: z.infer<typeof pointSiteDnsSchema>,
  serverIp: string,
) {
  const outcome = await pointDns({
    userId: actor.user.id,
    domain: target,
    serverIp,
    credentialId: input.credentialId,
    zoneId: input.zoneId,
    replace: input.replace === true,
    proxied: input.proxied === true,
  });
  if (!outcome.primaryOk)
    throw (
      pointDnsError(outcome) ??
      new AppError(
        "INVALID_REQUEST",
        `No connected Cloudflare zone can manage ${target}. Connect its zone or update DNS at your provider.`,
        409,
      )
    );
  const records = outcome.outcomes.flatMap((item) =>
    item.record ? [item.record] : [],
  );
  return {
    records,
    record: records[0],
    changed: outcome.changed,
    outcomes: outcome.outcomes.map(({ name, status }) => ({ name, status })),
  };
}
