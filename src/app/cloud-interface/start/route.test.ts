import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  consumeTicket: vi.fn(),
  discardContext: vi.fn(),
  discardSession: vi.fn(),
  verifyCookie: vi.fn(),
}));

vi.mock("@/server/cloud-interface/context", () => ({
  consumeTicket: mocks.consumeTicket,
  discardCloudInterfaceContext: mocks.discardContext,
}));
vi.mock("@/server/auth/session", () => ({
  appSecret: () => "s".repeat(32),
  discardCloudInterfaceSession: mocks.discardSession,
}));
vi.mock("@/lib/cloud-interface-cookie", () => ({
  CLOUD_INTERFACE_CONTEXT_COOKIE: "__Host-panelavo_cloud_context",
  CLOUD_INTERFACE_SESSION_COOKIE: "__Host-panelavo_cloud_session",
  signCloudInterfaceCookie: vi.fn(async () => "signed-new-context"),
  verifyCloudInterfaceCookie: mocks.verifyCookie,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: () => "panel.example.com",
}));

import { GET } from "./route";

const pending = {
  id: "new-context",
  userId: "user-1",
  username: "mukut",
  grantId: "grant-1",
  cloudBinding: "a".repeat(64),
  expiresAt: Date.now() + 60_000,
};

describe("cloud interface start", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.consumeTicket.mockResolvedValue({ ...pending });
    mocks.verifyCookie.mockResolvedValue({
      id: "old-context",
      expiresAt: Date.now() + 60_000,
    });
  });

  it("replaces only the old browser context when its cloud binding changes", async () => {
    const response = await GET(
      new Request(
        "http://localhost:10443/cloud-interface/start?ticket=valid",
        {
          headers: {
            cookie: "__Host-panelavo_cloud_context=old-signed-context",
          },
        },
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://panel.example.com/cloud-interface/approve",
    );
    expect(mocks.discardSession).toHaveBeenCalledOnce();
    expect(mocks.discardContext).toHaveBeenCalledWith("old-context");
  });

  it("keeps the matching native session and skips repeated consent", async () => {
    mocks.consumeTicket.mockResolvedValue({
      ...pending,
      approvedAt: Date.now() - 1_000,
    });
    mocks.verifyCookie.mockResolvedValue({
      id: "new-context",
      expiresAt: pending.expiresAt,
    });

    const response = await GET(
      new Request(
        "http://localhost:10443/cloud-interface/start?ticket=valid",
        {
          headers: {
            cookie: "__Host-panelavo_cloud_context=same-signed-context",
          },
        },
      ),
    );

    expect(response.headers.get("location")).toBe(
      "https://panel.example.com/cloud-interface/sso-complete",
    );
    expect(mocks.discardSession).not.toHaveBeenCalled();
    expect(mocks.discardContext).not.toHaveBeenCalled();
  });
});
