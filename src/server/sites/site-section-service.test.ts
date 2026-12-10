import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({
  manageSiteSection: vi.fn(),
  audit: vi.fn(),
  assertDiskGrowthAllowed: vi.fn(),
}));

vi.mock("@/server/auth/site-access", () => ({
  accessibleSiteForActor: vi.fn(),
  writableSiteForActor: vi.fn(async () => ({
    client: { manageSiteSection: mocks.manageSiteSection },
  })),
}));
vi.mock("@/server/sites/site-meta", () => ({
  getSiteMeta: vi.fn(async () => undefined),
}));
vi.mock("@/server/deploy/hooks", () => ({
  getDeployHooks: vi.fn(async () => []),
}));
vi.mock("@/server/system/storage-hygiene", () => ({
  assertDiskGrowthAllowed: mocks.assertDiskGrowthAllowed,
}));
vi.mock("@/server/security/log", () => ({
  audit: mocks.audit,
  auditContext: (value: unknown) => value,
}));

import { manageSiteSectionForActor } from "./site-section-service";

const actor = (authentication: PanelActor["authentication"]): PanelActor => ({
  authentication,
  user: { id: "user-1", username: "mukut", canCreateSites: true },
  cloudPanel: { cookies: {}, userId: "user-1" },
});

describe("rootless socket authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.manageSiteSection.mockResolvedValue({ run: { exitCode: 0 } });
  });

  it("rejects grants and revocations outside a native browser session", async () => {
    await expect(
      manageSiteSectionForActor(actor("mcp"), "app.example.com", "actions", {
        action: "fix",
        fix: "authorize-rootless-socket",
        socketRequest: "a".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    await expect(
      manageSiteSectionForActor(
        actor("api-token"),
        "app.example.com",
        "actions",
        { action: "fix", fix: "revoke-rootless-socket" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(mocks.manageSiteSection).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("passes the exact digest and audits a successful browser authorization", async () => {
    const socketRequest = "b".repeat(64);
    await manageSiteSectionForActor(
      actor("session"),
      "app.example.com",
      "actions",
      {
        action: "fix",
        fix: "authorize-rootless-socket",
        socketRequest,
      },
    );

    expect(mocks.manageSiteSection).toHaveBeenCalledWith(
      expect.anything(),
      "app.example.com",
      "actions",
      {
        action: "fix",
        fix: "authorize-rootless-socket",
        socketRequest,
      },
      undefined,
    );
    expect(mocks.audit).toHaveBeenCalledWith(
      "sites.docker_socket.authorized",
      "success",
      expect.objectContaining({
        actor: expect.anything(),
        target: { type: "site", id: "app.example.com" },
        details: expect.objectContaining({ socketRequest }),
      }),
    );
  });

  it("does not record a successful grant when the native fix fails", async () => {
    mocks.manageSiteSection.mockResolvedValue({ run: { exitCode: 1 } });
    await manageSiteSectionForActor(
      actor("session"),
      "app.example.com",
      "actions",
      {
        action: "fix",
        fix: "authorize-rootless-socket",
        socketRequest: "c".repeat(64),
      },
    );
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
