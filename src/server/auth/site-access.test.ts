import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "./site-access";

const { listSites, getAllSiteMeta } = vi.hoisted(() => ({
  listSites: vi.fn(),
  getAllSiteMeta: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({
  requireUser: vi.fn(),
  requireUserOrRedirect: vi.fn(),
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ listSites }),
}));
vi.mock("@/server/sites/site-meta", () => ({ getAllSiteMeta }));

import {
  accessibleDomainTargetForActor,
  accessibleSiteForActor,
  writableSiteForActor,
} from "./site-access";

const record = { cloudPanel: { cookies: {}, usernameHint: "user-a" } };

function actor(
  overrides: Record<string, unknown> = {},
  authentication: PanelActor["authentication"] = "session",
): PanelActor {
  return {
    user: {
      id: "1",
      username: "user-a",
      canCreateSites: false,
      panelRole: "user",
      ...overrides,
    },
    cloudPanel: record.cloudPanel,
    authentication,
  } as PanelActor;
}

describe("site access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listSites.mockResolvedValue([
      { id: "site-x-id", domain: "site-x.example.com" },
    ]);
    getAllSiteMeta.mockResolvedValue({});
  });

  it("returns 404 for an unassigned or recreated site", async () => {
    await expect(
      accessibleSiteForActor(actor(), "site-y.example.com"),
    ).rejects.toMatchObject({
      code: "SITE_NOT_FOUND",
      status: 404,
    });
  });

  it("checks site visibility before write permission", async () => {
    await expect(
      writableSiteForActor(actor(), "site-y.example.com"),
    ).rejects.toMatchObject({
      code: "SITE_NOT_FOUND",
      status: 404,
    });
    await expect(
      writableSiteForActor(actor(), "site-x.example.com"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403,
    });
  });

  it("allows an assigned panel admin to write", async () => {
    await expect(
      writableSiteForActor(
        actor({ canCreateSites: true, panelRole: "admin" }),
        "SITE-X.example.com",
      ),
    ).resolves.toMatchObject({
      site: { id: "site-x-id" },
    });
  });

  it("authorizes DNS aliases only through visible site metadata", async () => {
    getAllSiteMeta.mockResolvedValue({
      "site-x.example.com": { aliases: ["app.example.com"] },
      "site-y.example.com": { aliases: ["private.example.com"] },
    });
    await expect(
      accessibleDomainTargetForActor(actor(), "app.example.com"),
    ).resolves.toMatchObject({ site: { id: "site-x-id" } });
    await expect(
      accessibleDomainTargetForActor(actor(), "private.example.com"),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("applies the same alias and write boundary to non-browser actors", async () => {
    getAllSiteMeta.mockResolvedValue({
      "site-x.example.com": { aliases: ["app.example.com"] },
    });
    const mcpActor = actor({}, "mcp");

    await expect(
      accessibleDomainTargetForActor(mcpActor, "app.example.com"),
    ).resolves.toMatchObject({ site: { id: "site-x-id" } });
    await expect(
      accessibleDomainTargetForActor(mcpActor, "app.example.com", {
        write: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
  });
});
