import { jsonStore } from "@/server/storage/json-store";
import type { CloudPanelSite } from "@/types/cloudpanel";

export type SiteLabelRecord = { label: string; siteId: string };
type Store = { labels: Record<string, SiteLabelRecord> };

const store = jsonStore<Store>(
  "site-labels.json",
  () => ({ labels: {} }),
  (value) => {
    const parsed = value as Partial<Store>;
    return {
      labels:
        parsed?.labels && typeof parsed.labels === "object"
          ? parsed.labels
          : {},
    };
  },
);

export async function getLabelsForSites(sites: CloudPanelSite[]) {
  const labels = (await store.load()).labels;
  return Object.fromEntries(
    sites.flatMap((site) => {
      const record = labels[site.domain.toLowerCase()];
      return record && record.siteId === site.id
        ? [[site.domain.toLowerCase(), record.label]]
        : [];
    }),
  );
}

/** Every stored label, keyed by lowercase domain. */
export async function getAllSiteLabels() {
  return (await store.load()).labels;
}

export async function getSiteLabel(domain: string, siteId: string) {
  const record = (await store.load()).labels[domain.toLowerCase()];
  return record?.siteId === siteId ? record.label : undefined;
}

export async function setSiteLabel(
  domain: string,
  siteId: string,
  label: string,
) {
  const key = domain.toLowerCase();
  await store.mutate((value) => {
    if (label) value.labels[key] = { label, siteId };
    else delete value.labels[key];
  });
}

export async function removeSiteLabel(domain: string) {
  const key = domain.toLowerCase();
  await store.mutate((value) => {
    delete value.labels[key];
  });
}
