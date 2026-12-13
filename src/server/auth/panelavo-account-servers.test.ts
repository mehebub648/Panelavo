import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listLinks: vi.fn(),
  grantActive: vi.fn(),
  panelDomain: vi.fn(),
  recordCloud: vi.fn(),
}));

vi.mock("./panelavo-sso-store", () => ({
  listInternalPanelavoSsoLinks: mocks.listLinks,
}));
vi.mock("@/server/mcp/oauth", () => ({
  isMcpCloudInterfaceGrantActive: mocks.grantActive,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: mocks.panelDomain,
}));
vi.mock("@/server/settings/store", () => ({
  recordCloudServerIdentity: mocks.recordCloud,
}));

import {
  loadPanelavoAccountServers,
  refreshCloudServerIdentity,
  updatePanelavoAccountServerLabel,
} from "./panelavo-account-servers";

const installationId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const linkId = "33333333-3333-4333-8333-333333333333";
const expiresAt = Date.now() + 60_000;
const link = {
  id: linkId,
  issuer: "https://panelavo.cloud" as const,
  subject: "cloud-user-one",
  cloudUsername: "Cloud Alice",
  installationId,
  localUserId: "local-user-one",
  localUsername: "alice",
  connectionId,
  mcpClientId: "client-one",
  grantId: "grant-one",
  createdAt: Date.now(),
  serverListToken: `psl_${"a".repeat(43)}`,
  serverListExpiresAt: expiresAt,
};

function session(panelavoSsoLinkId?: string, twoFactorPending = false) {
  return {
    record: {
      panelavoSsoLinkId,
      twoFactorPending,
    },
  } as never;
}

function cloudResponse(overrides: Record<string, unknown> = {}) {
  return {
    subject: link.subject,
    username: "Cloud Alice",
    source: {
      connectionId,
      origin: "https://server.example",
      installationId,
      userId: "local-user-one",
    },
    expiresAt,
    servers: [
      {
        id: connectionId,
        origin: "https://server.example",
        serverIp: "203.0.113.8",
        region: "Frankfurt, Germany",
        localUsername: "alice",
        status: "active",
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.panelDomain.mockReturnValue("server.example");
  mocks.listLinks.mockResolvedValue([link]);
  mocks.grantActive.mockResolvedValue(true);
});

describe("Panelavo account server listing", () => {
  it("refreshes this server's Cloud label in the background at most every 15 minutes", async () => {
    const fetcher = vi.fn(async () => Response.json(cloudResponse()));
    const input = {
      session: session(linkId),
      localUserId: "refresh-user",
      fetcher,
    };
    refreshCloudServerIdentity(input);
    refreshCloudServerIdentity(input);
    await vi.waitFor(() => expect(mocks.recordCloud).toHaveBeenCalled());
    expect(fetcher).toHaveBeenCalledTimes(1);
    refreshCloudServerIdentity({ ...input, session: session(linkId, true), localUserId: "pending-mfa" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("uses the current SSO session link and returns validated server metadata", async () => {
    const fetcher = vi.fn(async () => Response.json(cloudResponse()));
    const result = await loadPanelavoAccountServers({
      session: session(linkId),
      localUserId: "local-user-one",
      fetcher,
    });

    expect(result).toEqual({
      state: "ready",
      account: { username: "Cloud Alice" },
      servers: [
        expect.objectContaining({
          id: connectionId,
          serverIp: "203.0.113.8",
          region: "Frankfurt, Germany",
          current: true,
        }),
      ],
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://panelavo.cloud/api/account/servers",
      expect.objectContaining({
        redirect: "error",
        cache: "no-store",
        headers: expect.objectContaining({
          authorization: `Bearer ${link.serverListToken}`,
          "x-panelavo-account-servers-version": "2",
        }),
      }),
    );
    expect(mocks.recordCloud).toHaveBeenCalledWith({
      label: null,
      region: "Frankfurt, Germany",
    });
  });

  it("requires an explicit owned account when distinct Panelavo subjects are linked", async () => {
    mocks.listLinks.mockResolvedValue([
      link,
      {
        ...link,
        id: "44444444-4444-4444-8444-444444444444",
        subject: "cloud-user-two",
        cloudUsername: "Cloud Bob",
        connectionId: "55555555-5555-4555-8555-555555555555",
      },
    ]);

    await expect(
      loadPanelavoAccountServers({
        session: session(),
        localUserId: "local-user-one",
        accountId: "66666666-6666-4666-8666-666666666666",
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      loadPanelavoAccountServers({
        session: session(),
        localUserId: "local-user-one",
      }),
    ).resolves.toEqual({
      state: "choose_account",
      servers: [],
      accounts: [
        { id: linkId, username: "Cloud Alice" },
        {
          id: "44444444-4444-4444-8444-444444444444",
          username: "Cloud Bob",
        },
      ],
    });
  });

  it("uses the freshest live credential when the same Cloud subject has duplicate links", async () => {
    const fresh = {
      ...link,
      id: "44444444-4444-4444-8444-444444444444",
      createdAt: link.createdAt + 1,
      serverListToken: `psl_${"b".repeat(43)}`,
    };
    mocks.listLinks.mockResolvedValue([link, fresh]);
    const fetcher = vi.fn(async () => Response.json(cloudResponse()));

    await loadPanelavoAccountServers({
      session: session(),
      localUserId: "local-user-one",
      fetcher,
    });

    expect(fetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: `Bearer ${fresh.serverListToken}`,
        }),
      }),
    );
  });

  it("returns sign-in without contacting Cloud when the credential expired or its live grant was revoked", async () => {
    const fetcher = vi.fn();
    mocks.listLinks.mockResolvedValue([
      { ...link, serverListExpiresAt: Date.now() - 1 },
    ]);
    await expect(
      loadPanelavoAccountServers({
        session: session(linkId),
        localUserId: "local-user-one",
        fetcher,
      }),
    ).resolves.toMatchObject({
      state: "sign_in",
      signInUrl: `/api/auth/panelavo/start?connection=${connectionId}`,
    });
    expect(fetcher).not.toHaveBeenCalled();

    mocks.listLinks.mockResolvedValue([link]);
    mocks.grantActive.mockResolvedValue(false);
    await expect(
      loadPanelavoAccountServers({
        session: session(linkId),
        localUserId: "local-user-one",
        fetcher,
      }),
    ).resolves.toMatchObject({ state: "sign_in" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects mismatched source metadata, unsafe origins, and invalid server IPs", async () => {
    for (const response of [
      cloudResponse({
        source: { ...cloudResponse().source, userId: "another-user" },
      }),
      cloudResponse({
        servers: [
          {
            ...cloudResponse().servers[0],
            origin: "https://user@evil.example",
          },
        ],
      }),
      cloudResponse({
        servers: [
          { ...cloudResponse().servers[0], origin: "https://127.0.0.1" },
        ],
      }),
      cloudResponse({
        servers: [
          { ...cloudResponse().servers[0], origin: "https://panelavo.local" },
        ],
      }),
      cloudResponse({
        servers: [{ ...cloudResponse().servers[0], origin: "https://server" }],
      }),
      cloudResponse({
        servers: [{ ...cloudResponse().servers[0], serverIp: "not-an-ip" }],
      }),
    ]) {
      await expect(
        loadPanelavoAccountServers({
          session: session(linkId),
          localUserId: "local-user-one",
          fetcher: vi.fn(async () => Response.json(response)),
        }),
      ).rejects.toBeTruthy();
    }
  });

  it("blocks listing while live MFA verification is pending", async () => {
    await expect(
      loadPanelavoAccountServers({
        session: session(linkId, true),
        localUserId: "local-user-one",
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.listLinks).not.toHaveBeenCalled();
  });
});

describe("Panelavo account server labels", () => {
  it("accepts optional labels while retaining compatibility with an older Cloud list", async () => {
    const body = cloudResponse();
    const result = await loadPanelavoAccountServers({
      session: session(linkId),
      localUserId: link.localUserId,
      fetcher: vi.fn(async () =>
        Response.json({
          ...body,
          servers: [{ ...body.servers[0], label: "Server 1" }],
        }),
      ),
    });
    expect(result.servers[0]).toMatchObject({
      label: "Server 1",
      serverIp: "203.0.113.8",
    });
  });

  it.each([
    ["  Server 1  ", "Server 1"],
    ["", null],
  ])("saves only normalized label metadata: %s", async (input, saved) => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(cloudResponse()))
      .mockResolvedValueOnce(Response.json({ label: saved }));
    const result = await updatePanelavoAccountServerLabel({
      session: session(linkId),
      localUserId: link.localUserId,
      connectionId,
      label: input as string,
      fetcher,
    });
    expect(result).toEqual({ label: saved });
    expect(JSON.stringify(result)).not.toContain(link.serverListToken);
    expect(fetcher).toHaveBeenLastCalledWith(
      `https://panelavo.cloud/api/account/servers/${connectionId}/label`,
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: expect.objectContaining({
          authorization: `Bearer ${link.serverListToken}`,
        }),
        body: JSON.stringify({ label: saved || "" }),
      }),
    );
  });

  it("does not send a mutation for a server outside the verified account list", async () => {
    const fetcher = vi.fn(async () => Response.json(cloudResponse()));
    await expect(
      updatePanelavoAccountServerLabel({
        session: session(linkId),
        localUserId: link.localUserId,
        connectionId: "44444444-4444-4444-8444-444444444444",
        label: "Other",
        fetcher,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not mutate with mismatched source identity or revoked/expired local authorization", async () => {
    const invalid = cloudResponse({
      source: { ...cloudResponse().source, userId: "other" },
    });
    const fetcher = vi.fn(async () => Response.json(invalid));
    const input = {
      session: session(linkId),
      localUserId: link.localUserId,
      connectionId,
      label: "Server",
      fetcher,
    };
    await expect(updatePanelavoAccountServerLabel(input)).rejects.toMatchObject(
      { status: 403 },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockClear();
    mocks.grantActive.mockResolvedValue(false);
    await expect(updatePanelavoAccountServerLabel(input)).rejects.toMatchObject(
      { status: 403 },
    );
    expect(fetcher).not.toHaveBeenCalled();
    mocks.grantActive.mockResolvedValue(true);
    mocks.listLinks.mockResolvedValue([
      { ...link, serverListExpiresAt: Date.now() - 1 },
    ]);
    await expect(updatePanelavoAccountServerLabel(input)).rejects.toMatchObject(
      { status: 403 },
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["a".repeat(81), "two\nlines", "bad\u0000label"])(
    "rejects an invalid label before contacting Cloud",
    async (label) => {
      const fetcher = vi.fn();
      await expect(
        updatePanelavoAccountServerLabel({
          session: session(linkId),
          localUserId: link.localUserId,
          connectionId,
          label,
          fetcher,
        }),
      ).rejects.toBeTruthy();
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("reports a rejected or unconfirmed save without claiming success", async () => {
    for (const response of [
      new Response(null, { status: 401 }),
      Response.json({ label: "Different" }),
    ]) {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(Response.json(cloudResponse()))
        .mockResolvedValueOnce(response);
      await expect(
        updatePanelavoAccountServerLabel({
          session: session(linkId),
          localUserId: link.localUserId,
          connectionId,
          label: "Server 1",
          fetcher,
        }),
      ).rejects.toBeTruthy();
    }
  });
});
