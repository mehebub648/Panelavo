import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  createSession: vi.fn(),
  completePanelavoSso: vi.fn(),
  consumePanelavoSsoTransaction: vi.fn(),
  loadContext: vi.fn(),
  markCloudInterfaceSsoReady: vi.fn(),
  getPanelPublicDomain: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/server/auth/session", () => ({
  createSession: mocks.createSession,
  TWO_FACTOR_CHALLENGE_SECONDS: 600,
}));
vi.mock("@/server/auth/panelavo-sso", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/panelavo-sso")>()),
  completePanelavoSso: mocks.completePanelavoSso,
}));
vi.mock("@/server/auth/panelavo-sso-store", () => ({
  consumePanelavoSsoTransaction: mocks.consumePanelavoSsoTransaction,
  PANELAVO_SSO_ISSUER: "https://panelavo.cloud",
  PANELAVO_SSO_TRANSACTION_COOKIE: "__Host-panelavo_sso_transaction",
}));
vi.mock("@/server/cloud-interface/context", () => ({
  loadContext: mocks.loadContext,
  markCloudInterfaceSsoReady: mocks.markCloudInterfaceSsoReady,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: mocks.getPanelPublicDomain,
}));

import { GET } from "./route";
import { PanelavoSsoConnectionError } from "@/server/auth/panelavo-sso";

const connectionId = "11111111-1111-4111-8111-111111111111";
const cloudPanel = {
  cookies: {},
  usernameHint: "alice",
  userId: "user-one",
  cliAuthenticated: true,
};
const link = {
  id: "link-one",
  issuer: "https://panelavo.cloud",
  subject: "cloud-one",
  installationId: "install-one",
  localUserId: "user-one",
  localUsername: "alice",
  connectionId,
  mcpClientId: "client-one",
  grantId: "grant-one",
  createdAt: Date.now(),
};
const user = {
  id: "user-one",
  username: "alice",
  canCreateSites: false,
  status: true,
  mfa: false,
};
const transaction = {
  stateHash: "state-hash",
  nonce: "nonce-one",
  verifier: "verifier-one",
  intent: "login" as const,
  nativeOrigin: "https://server.example",
  installationId: "install-one",
  expiresAt: Date.now() + 60_000,
};
const context = {
  id: "context-one",
  userId: "user-one",
  username: "alice",
  grantId: "grant-one",
  cloudBinding: "a".repeat(64),
  connectionId,
  expiresAt: Date.now() + 60_000,
  approvedAt: Date.now(),
};

function callbackRequest() {
  return new Request(
    "https://server.example/api/auth/panelavo/callback?code=code-one&state=state-one",
  );
}

function completed(overrides: {
  mfa?: boolean;
  contextId?: string;
} = {}) {
  return {
    transaction: {
      ...transaction,
      ...(overrides.contextId ? { contextId: overrides.contextId } : {}),
    },
    claims: {},
    link,
    cloudPanel,
    user: { ...user, mfa: overrides.mfa ?? false },
  };
}

describe("Panelavo SSO callback", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getPanelPublicDomain.mockReturnValue("server.example");
    mocks.cookies.mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: "browser-state" }),
    });
    mocks.completePanelavoSso.mockResolvedValue(completed());
    mocks.markCloudInterfaceSsoReady.mockResolvedValue(context);
  });

  it("creates only an MFA-pending native session for a cloud launch", async () => {
    mocks.completePanelavoSso.mockResolvedValue(
      completed({ mfa: true, contextId: context.id }),
    );
    mocks.loadContext.mockResolvedValue(context);

    const response = await GET(callbackRequest());

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://server.example/login?reason=panelavo-mfa",
    );
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.createSession).toHaveBeenCalledWith(
      {
        cloudPanel: { ...cloudPanel, pendingTwoFactor: true },
        twoFactorPending: true,
        panelavoSsoLinkId: link.id,
        panelavoSsoPending: {
          linkId: link.id,
          contextId: context.id,
          connectionId,
        },
      },
      { maxAgeSeconds: 600, cookieScope: "normal" },
    );
    expect(mocks.markCloudInterfaceSsoReady).not.toHaveBeenCalled();
  });

  it("marks a valid cloud launch ready once without opening a native session", async () => {
    mocks.completePanelavoSso.mockResolvedValue(
      completed({ contextId: context.id }),
    );
    mocks.loadContext.mockResolvedValue(context);

    const response = await GET(callbackRequest());

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://panelavo.cloud/servers/${connectionId}`,
    );
    expect(mocks.markCloudInterfaceSsoReady).toHaveBeenCalledOnce();
    expect(mocks.markCloudInterfaceSsoReady).toHaveBeenCalledWith(
      context.id,
      link.id,
    );
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("fails closed when the cloud context user or connection does not match", async () => {
    mocks.completePanelavoSso.mockResolvedValue(
      completed({ contextId: context.id }),
    );
    mocks.loadContext
      .mockResolvedValueOnce({ ...context, userId: "another-user" })
      .mockResolvedValueOnce({
        ...context,
        connectionId: "22222222-2222-4222-8222-222222222222",
      });

    const userMismatch = await GET(callbackRequest());
    const connectionMismatch = await GET(callbackRequest());

    for (const response of [userMismatch, connectionMismatch]) {
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "https://server.example/panelavo-login?reason=failed",
      );
    }
    expect(mocks.markCloudInterfaceSsoReady).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("creates a normal SSO-linked local session for direct login", async () => {
    const response = await GET(callbackRequest());

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://server.example/sites",
    );
    expect(mocks.loadContext).not.toHaveBeenCalled();
    expect(mocks.markCloudInterfaceSsoReady).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.createSession).toHaveBeenCalledWith(
      { cloudPanel, user, panelavoSsoLinkId: link.id },
      { cookieScope: "normal" },
    );
  });

  it("offers exact Cloud recovery when the native OAuth connection is inactive", async () => {
    mocks.completePanelavoSso.mockRejectedValue(
      new PanelavoSsoConnectionError(connectionId),
    );

    const response = await GET(callbackRequest());

    expect(response.headers.get("location")).toBe(
      `https://server.example/panelavo-login?reason=reconnect&connection=${connectionId}`,
    );
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("uses the saved connection when Cloud denies a matching login attempt", async () => {
    mocks.consumePanelavoSsoTransaction.mockResolvedValue({
      ...transaction,
      connectionId,
    });

    const response = await GET(
      new Request(
        "https://server.example/api/auth/panelavo/callback?error=access_denied&state=browser-state&connection=untrusted",
      ),
    );

    expect(response.headers.get("location")).toBe(
      `https://server.example/panelavo-login?reason=reconnect&connection=${connectionId}`,
    );
    expect(mocks.consumePanelavoSsoTransaction).toHaveBeenCalledWith("browser-state");
    expect(mocks.completePanelavoSso).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("keeps Cloud errors with mismatched browser state generic", async () => {
    const response = await GET(
      new Request(
        "https://server.example/api/auth/panelavo/callback?error=access_denied&state=untrusted",
      ),
    );

    expect(response.headers.get("location")).toBe(
      "https://server.example/panelavo-login?reason=failed",
    );
    expect(mocks.consumePanelavoSsoTransaction).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("keeps native MFA for a selected top-level connection", async () => {
    mocks.completePanelavoSso.mockResolvedValue({
      ...completed({ mfa: true }),
      transaction: { ...transaction, connectionId },
    });

    const response = await GET(callbackRequest());

    expect(response.headers.get("location")).toBe(
      "https://server.example/login?reason=panelavo-mfa",
    );
    expect(mocks.createSession).toHaveBeenCalledWith(
      {
        cloudPanel: { ...cloudPanel, pendingTwoFactor: true },
        twoFactorPending: true,
        panelavoSsoLinkId: link.id,
        panelavoSsoPending: { linkId: link.id },
      },
      { maxAgeSeconds: 600, cookieScope: "normal" },
    );
    expect(mocks.markCloudInterfaceSsoReady).not.toHaveBeenCalled();
  });
});
