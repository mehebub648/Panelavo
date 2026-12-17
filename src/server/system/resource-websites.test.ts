import { beforeEach, expect, it, vi } from "vitest";
import type { ServerResources } from "@/types/cloudpanel";

const mocks = vi.hoisted(() => ({ meta: vi.fn(), labels: vi.fn() }));
vi.mock("@/server/sites/site-meta", () => ({ getAllSiteMeta: mocks.meta }));
vi.mock("@/server/sites/site-labels", () => ({ getAllSiteLabels: mocks.labels }));

import { nameResourceWebsites } from "./resource-websites";

const website = (domain: string, siteId?: string) => ({
  ...(siteId ? { siteId } : {}),
  domain,
  siteUser: "u",
  type: "php" as const,
  cpuPercent: 0,
  memoryBytes: 0,
  processes: 0,
  diskShared: false,
  sources: [],
});

beforeEach(() => {
  mocks.meta.mockResolvedValue({
    "site-21004.1-2-3-4.example.net": { aliases: ["shop.example.com", "www.shop.example.com"] },
    "api-svc.example.net": { aliases: [], serviceName: "Orders API" },
  });
  mocks.labels.mockResolvedValue({
    "site-21004.1-2-3-4.example.net": { label: "Main shop", siteId: "7" },
    "old.example.net": { label: "Deleted site", siteId: "1" },
  });
});

it("uses the added domain and label, like the Websites list", async () => {
  const named = await nameResourceWebsites({
    websites: [
      website("site-21004.1-2-3-4.example.net", "7"),
      website("api-svc.example.net", "8"),
      website("old.example.net", "9"),
      website("plain.example.net"),
    ],
  } as unknown as ServerResources);
  expect(named.websites.map(({ displayDomain, label }) => ({ displayDomain, label }))).toEqual([
    { displayDomain: "shop.example.com", label: "Main shop" },
    { displayDomain: "api-svc.example.net", label: "Orders API" },
    // A label stored for another site id with the same domain is not shown.
    { displayDomain: "old.example.net", label: undefined },
    { displayDomain: "plain.example.net", label: undefined },
  ]);
});
