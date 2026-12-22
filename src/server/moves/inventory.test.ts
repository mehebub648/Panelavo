import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import { setSiteMeta } from "@/server/sites/site-meta";

const mocks = vi.hoisted(() => ({ site: {} as Record<string, unknown>, client: {} }));
vi.mock("@/server/auth/site-access", () => ({
  accessibleSiteForActor: async () => ({ site: mocks.site, client: mocks.client }),
}));

import { buildMoveInventory } from "./inventory";

const actor = { cloudPanel: {} } as PanelActor;
beforeEach(() => {
  mocks.site = {
    id: "7",
    domain: "site-21000.example.test",
    type: "docker",
    siteUser: "site-21000",
    rootDirectory: "site-21000.example.test",
    reverseProxyUrl: "http://127.0.0.1:21000",
    url: "",
  };
  mocks.client = {
    getSiteSections: async () => ({
      databases: {
        items: [
          { name: "app", users: ["app"], bytes: 5, exposure: { status: "public" } },
        ],
      },
      "cron-jobs": { items: [{ command: "SECRET=cron-secret run" }] },
      users: {
        ssh: ["dev"],
        ftp: [],
        keyPair: { publicKey: "ssh-key-material", privateKeyMasked: "masked" },
      },
    }),
    getSiteSection: async () => ({
      compose: { rootless: { ready: true }, projectIdentity: { status: "existing" } },
      migration: { legacyRootfulDetected: false },
    }),
    getServerStorage: async () => ({
      groups: [{ id: "site-users", details: [{ label: "site-21000", bytes: 99 }] }],
    }),
  };
});

describe("buildMoveInventory", () => {
  it("describes a website with counts and names only", async () => {
    await setSiteMeta("site-21000.example.test", {
      id: 21000,
      category: "personal",
      aliases: ["App.example"],
      block: "none",
    });
    const inventory = await buildMoveInventory(actor, "site-21000.example.test");
    expect(inventory).toMatchObject({
      type: "docker",
      appPort: 21000,
      siteId: 21000,
      aliases: ["app.example"],
      homeBytes: 99,
      cronJobs: 1,
      extraUsers: 1,
      databases: [{ name: "app", users: ["app"], bytes: 5, remote: true }],
      docker: { ready: true, project: "existing", legacyRootful: false },
    });
    const text = JSON.stringify(inventory);
    expect(text).not.toContain("cron-secret");
    expect(text).not.toContain("ssh-key-material");
  });

  it("points a project endpoint to its parent", async () => {
    await setSiteMeta("site-21000.example.test", {
      id: 21000,
      category: "personal",
      aliases: [],
      block: "none",
      parent: "parent.example",
    });
    await expect(
      buildMoveInventory(actor, "site-21000.example.test"),
    ).rejects.toThrow("parent.example");
  });
});
