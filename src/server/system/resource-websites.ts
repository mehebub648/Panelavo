import type { ServerResources } from "@/types/cloudpanel";
import { getAllSiteLabels } from "@/server/sites/site-labels";
import { getAllSiteMeta } from "@/server/sites/site-meta";

/**
 * Names each website the way the Websites list does: its first added domain
 * instead of a generated `site-<n>` system domain, and its label (or a linked
 * service's name). A label set on a deleted site with the same domain is not
 * shown: it must carry this site's CloudPanel id.
 */
export async function nameResourceWebsites(resources: ServerResources): Promise<ServerResources> {
  const [meta, labels] = await Promise.all([getAllSiteMeta(), getAllSiteLabels()]);
  return {
    ...resources,
    websites: resources.websites.map((website) => {
      const key = website.domain.toLowerCase();
      const record = labels[key];
      const label =
        (record && (!website.siteId || record.siteId === website.siteId) ? record.label : undefined) ||
        meta[key]?.serviceName;
      const displayDomain = meta[key]?.aliases?.[0] || website.domain;
      return { ...website, displayDomain, ...(label ? { label } : {}) };
    }),
  };
}
