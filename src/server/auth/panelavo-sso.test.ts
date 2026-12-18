import { generateKeyPairSync, sign } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  consume: vi.fn(),
  findLink: vi.fn(),
  grantUnlinked: vi.fn(),
  rebindLink: vi.fn(),
  saveLink: vi.fn(),
  saveServerListCredential: vi.fn(),
  saveTransaction: vi.fn(),
  getCurrentUser: vi.fn(),
  registration: vi.fn(),
  panelDomain: vi.fn(),
  findGrant: vi.fn(),
  grantActive: vi.fn(),
  revokeSessions: vi.fn(),
}));

vi.mock("./panelavo-sso-store", () => ({
  PANELAVO_SSO_ISSUER: "https://panelavo.cloud",
  consumePanelavoSsoTransaction: mocks.consume,
  findPanelavoSsoLink: mocks.findLink,
  isPanelavoSsoGrantUnlinked: mocks.grantUnlinked,
  rebindPanelavoSsoLinkCredential: mocks.rebindLink,
  savePanelavoSsoLink: mocks.saveLink,
  savePanelavoServerListCredential: mocks.saveServerListCredential,
  savePanelavoSsoTransaction: mocks.saveTransaction,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ getCurrentUser: mocks.getCurrentUser }),
}));
vi.mock("./session", () => ({ revokePanelavoSsoSessions: mocks.revokeSessions }));
vi.mock("@/server/registration/store", () => ({
  getOrCreateInstallationId: mocks.registration,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: mocks.panelDomain,
}));
vi.mock("@/server/mcp/oauth", () => ({
  findActiveMcpCloudInterfaceGrant: mocks.findGrant,
  isMcpCloudInterfaceGrantActive: mocks.grantActive,
}));

import {
  beginPanelavoSso,
  completePanelavoSso,
  panelavoReturnPath,
} from "./panelavo-sso";

const installationId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const transaction = {
  stateHash: "hash",
  nonce: "nonce-one",
  verifier: "verifier-one",
  intent: "login" as const,
  nativeOrigin: "https://server.example",
  installationId,
  expiresAt: Date.now() + 60_000,
};
const link = {
  id: "33333333-3333-4333-8333-333333333333",
  issuer: "https://panelavo.cloud" as const,
  subject: "cloud-user-one",
  installationId,
  localUserId: "local-user-one",
  localUsername: "alice",
  connectionId,
  mcpClientId: "client-one",
  grantId: "grant-one",
  createdAt: Date.now(),
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "key-one" };

function jwt(overrides: Record<string, unknown> = {}) {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", kid: "key-one", typ: "JWT" }),
  ).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: "https://panelavo.cloud",
      aud: "https://server.example",
      sub: "cloud-user-one",
      nonce: "nonce-one",
      iat: now,
      exp: now + 300,
      auth_time: now,
      panelavo_user_id: "local-user-one",
      panelavo_installation_id: installationId,
      panelavo_connection_id: connectionId,
      panelavo_mcp_client_id: "client-one",
      preferred_username: "Cloud Alice",
      ...overrides,
    }),
  ).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

function fetcher(
  idToken = jwt(),
  serverListCredential?: { token: string; expiresAt: number },
) {
  return vi.fn(async (url: string | URL) => {
    if (String(url).endsWith("/sso/token"))
      return Response.json({
        id_token: idToken,
        ...(serverListCredential
          ? {
              panelavo_server_list_token: serverListCredential.token,
              panelavo_server_list_expires_at: serverListCredential.expiresAt,
            }
          : {}),
      });
    return Response.json({ keys: [publicJwk] });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.panelDomain.mockReturnValue("server.example");
  mocks.registration.mockResolvedValue(installationId);
  mocks.consume.mockResolvedValue(transaction);
  mocks.findLink.mockResolvedValue(link);
  mocks.findGrant.mockResolvedValue({ id: "grant-one", username: "alice" });
  mocks.grantUnlinked.mockResolvedValue(false);
  mocks.grantActive.mockResolvedValue(true);
  mocks.getCurrentUser.mockResolvedValue({
    id: "local-user-one",
    username: "alice",
    canCreateSites: false,
    status: true,
  });
  mocks.rebindLink.mockImplementation(async (input) => ({
    ...link,
    mcpClientId: input.mcpClientId,
    grantId: input.grantId,
  }));
  mocks.saveServerListCredential.mockImplementation(
    async (_id, _localUserId, credential) => ({
      ...link,
      serverListToken: credential.token,
      serverListExpiresAt: credential.expiresAt,
    }),
  );
});

describe("Panelavo native SSO client", () => {
  it("uses only the fixed provider and S256 callback contract", async () => {
    const result = await beginPanelavoSso({
      intent: "login",
      connectionId,
    });
    const url = new URL(result.authorizationUrl);
    expect(url.origin + url.pathname).toBe(
      "https://panelavo.cloud/sso/authorize",
    );
    expect(url.searchParams.get("client_id")).toBe("https://server.example");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://server.example/api/auth/panelavo/callback",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe(
      "openid panelavo:servers:read panelavo:servers:labels",
    );
    expect(url.searchParams.get("panelavo_connection_id")).toBe(connectionId);
    expect(mocks.saveTransaction).toHaveBeenCalledOnce();
    expect(mocks.saveTransaction).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ connectionId }),
    );
  });

  it("keeps only a website page as the Cloud sign-in landing path", async () => {
    expect(panelavoReturnPath("/sites/shop.example.com")).toBe("/sites/shop.example.com");
    expect(panelavoReturnPath("/sites/shop.example.com/operations")).toBe(
      "/sites/shop.example.com/operations",
    );
    for (const value of [
      "//evil.example",
      "https://evil.example/sites/a.com",
      "/sites/a.com/../../users",
      "/sites/a.com?next=//evil",
      "/users",
      "/sites/A..B/x/y",
      "",
      null,
    ])
      expect(panelavoReturnPath(value)).toBeUndefined();
    await beginPanelavoSso({ intent: "login", returnPath: "//evil.example" });
    expect(mocks.saveTransaction).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.not.objectContaining({ returnPath: expect.anything() }),
    );
    await beginPanelavoSso({ intent: "login", returnPath: "/sites/shop.example.com" });
    expect(mocks.saveTransaction).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ returnPath: "/sites/shop.example.com" }),
    );
  });

  it("accepts a signed identity only through an explicit active local link", async () => {
    const result = await completePanelavoSso(
      { code: "code", state: "state", cookieState: "state" },
      fetcher(),
    );
    expect(result.link.id).toBe(link.id);
    expect(mocks.findGrant).toHaveBeenCalledWith(
      "client-one",
      "local-user-one",
    );
    expect(result.user.id).toBe("local-user-one");
    expect(mocks.rebindLink).not.toHaveBeenCalled();
  });

  it("rebinds only the current credential for the same signed linked identity", async () => {
    mocks.findGrant.mockResolvedValue({ id: "grant-two", username: "alice" });
    mocks.getCurrentUser.mockResolvedValue({
      id: "local-user-one",
      username: "alice",
      role: "user",
      panelRole: "user",
      canCreateSites: false,
      status: true,
    });
    const result = await completePanelavoSso(
      { code: "code", state: "state", cookieState: "state" },
      fetcher(jwt({ panelavo_mcp_client_id: "client-two" })),
    );

    expect(mocks.getCurrentUser).toHaveBeenCalledWith(
      expect.objectContaining({
        usernameHint: "alice",
        userId: "local-user-one",
      }),
    );
    expect(mocks.rebindLink).toHaveBeenCalledWith({
      id: link.id,
      issuer: link.issuer,
      subject: link.subject,
      installationId,
      localUserId: link.localUserId,
      connectionId,
      previousMcpClientId: "client-one",
      previousGrantId: "grant-one",
      mcpClientId: "client-two",
      grantId: "grant-two",
    });
    expect(result.link).toMatchObject({
      id: link.id,
      mcpClientId: "client-two",
      grantId: "grant-two",
    });
    expect(result.user.panelRole).toBe("user");
    expect(mocks.grantActive).toHaveBeenCalledWith(
      "grant-two",
      "local-user-one",
    );
    expect(mocks.revokeSessions).toHaveBeenCalledWith(link.id);
  });

  it("fails closed if the exact linked credential changes during rebinding", async () => {
    mocks.findGrant.mockResolvedValue({ id: "grant-two", username: "alice" });
    mocks.rebindLink.mockResolvedValue(null);

    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(jwt({ panelavo_mcp_client_id: "client-two" })),
      ),
    ).rejects.toThrow("changed during login");
  });

  it("stores an optional server-list credential only after validating the linked identity", async () => {
    const expiresAt = Date.now() + 60_000;
    const token = `psl_${"a".repeat(43)}`;
    const result = await completePanelavoSso(
      { code: "code", state: "state", cookieState: "state" },
      fetcher(jwt(), { token, expiresAt }),
    );

    expect(mocks.saveServerListCredential).toHaveBeenCalledWith(
      link.id,
      "local-user-one",
      { token, expiresAt },
    );
    expect(result.link.serverListToken).toBe(token);
  });

  it("rejects malformed server-list credentials after validating the native link", async () => {
    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(jwt(), {
          token: "invalid-token",
          expiresAt: Date.now() + 60_000,
        }),
      ),
    ).rejects.toThrow("invalid server-list authorization");
    expect(mocks.findLink).toHaveBeenCalled();
    expect(mocks.saveServerListCredential).not.toHaveBeenCalled();
  });

  it("rejects nonce substitution before resolving a native link", async () => {
    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(jwt({ nonce: "attacker-nonce" })),
      ),
    ).rejects.toThrow("identity checks failed");
    expect(mocks.findLink).not.toHaveBeenCalled();
  });

  it("rejects an identity without its exact live MCP connection grant", async () => {
    mocks.findGrant.mockResolvedValue(null);
    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(),
      ),
    ).rejects.toMatchObject({
      message: "This Panelavo connection is no longer active.",
      connectionId,
    });
    expect(mocks.rebindLink).not.toHaveBeenCalled();
  });

  it("links the first Cloud sign-in through the grant its local user approved", async () => {
    mocks.findLink.mockResolvedValue(null);
    mocks.saveLink.mockImplementation(async (input) => ({ ...link, ...input }));
    const result = await completePanelavoSso(
      { code: "code", state: "state", cookieState: "state" },
      fetcher(),
    );
    expect(mocks.grantUnlinked).toHaveBeenCalledWith("grant-one");
    expect(mocks.getCurrentUser).toHaveBeenCalledWith(
      expect.objectContaining({ usernameHint: "alice", userId: "local-user-one" }),
    );
    expect(mocks.saveLink).toHaveBeenCalledWith({
      subject: "cloud-user-one",
      installationId,
      localUserId: "local-user-one",
      localUsername: "alice",
      connectionId,
      mcpClientId: "client-one",
      grantId: "grant-one",
      cloudUsername: "Cloud Alice",
    });
    expect(result.link.grantId).toBe("grant-one");
    expect(result.user.id).toBe("local-user-one");
  });

  it("does not link itself when the approving local account changed", async () => {
    mocks.findLink.mockResolvedValue(null);
    mocks.getCurrentUser.mockResolvedValue({ id: "someone-else", username: "alice", status: true });
    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(),
      ),
    ).rejects.toThrow("linked local account has changed");
    expect(mocks.saveLink).not.toHaveBeenCalled();
  });

  it("does not recreate a removed or revoked local link", async () => {
    mocks.findLink.mockResolvedValue(null);
    mocks.grantUnlinked.mockResolvedValue(true);
    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(jwt({ panelavo_mcp_client_id: "client-two" })),
      ),
    ).rejects.toThrow("not linked yet");
    expect(mocks.rebindLink).not.toHaveBeenCalled();
    expect(mocks.saveLink).not.toHaveBeenCalled();
  });

  it("rejects a different connection identity selected by a normal login", async () => {
    mocks.consume.mockResolvedValue({ ...transaction, connectionId });

    await expect(
      completePanelavoSso(
        { code: "code", state: "state", cookieState: "state" },
        fetcher(
          jwt({
            panelavo_connection_id: "44444444-4444-4444-8444-444444444444",
          }),
        ),
      ),
    ).rejects.toThrow("does not match this local account");
    expect(mocks.findGrant).not.toHaveBeenCalled();
    expect(mocks.findLink).not.toHaveBeenCalled();
  });
});
