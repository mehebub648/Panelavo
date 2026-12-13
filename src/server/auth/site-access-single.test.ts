import { beforeEach, expect, it, vi } from "vitest";
import type { PanelActor } from "./site-access";

const mocks = vi.hoisted(() => ({ listSites: vi.fn(), getSite: vi.fn() }));
vi.mock("@/server/auth/require-user", () => ({
  requireUser: vi.fn(),
  requireUserOrRedirect: vi.fn(),
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    listSites: mocks.listSites,
    getSite: mocks.getSite,
  }),
}));
vi.mock("@/server/sites/site-meta", () => ({ getAllSiteMeta: vi.fn() }));

import { accessibleSiteForActor } from "./site-access";

const actor = {
  user: { id: "1", username: "user-a", panelRole: "user" },
  cloudPanel: { cookies: {}, usernameHint: "user-a" },
  authentication: "session",
} as unknown as PanelActor;

beforeEach(() => vi.resetAllMocks());

it("authorizes one website without loading the whole list", async () => {
  mocks.getSite.mockResolvedValue({ id: "x", domain: "site-x.example.com" });
  const access = await accessibleSiteForActor(actor, "Site-X.example.com");
  expect(access.site.domain).toBe("site-x.example.com");
  expect(mocks.getSite).toHaveBeenCalledWith(
    actor.cloudPanel,
    "Site-X.example.com",
  );
  expect(mocks.listSites).not.toHaveBeenCalled();
});

it("answers 404 when the live lookup finds no website the user may open", async () => {
  mocks.getSite.mockResolvedValue(null);
  await expect(
    accessibleSiteForActor(actor, "site-y.example.com"),
  ).rejects.toMatchObject({ code: "SITE_NOT_FOUND", status: 404 });
});
