import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  load: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({
  requireUser: mocks.requireUser,
}));
vi.mock("@/server/auth/panelavo-account-servers", () => ({
  loadPanelavoAccountServers: mocks.load,
}));

import { GET } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireUser.mockResolvedValue({
    user: { id: "local-user-one" },
    record: { panelavoSsoLinkId: "link-one", twoFactorPending: false },
  });
  mocks.load.mockResolvedValue({
    state: "ready",
    account: { username: "Cloud Alice" },
    servers: [],
  });
});

it("uses the authenticated local session and selected owned account", async () => {
  const accountId = "33333333-3333-4333-8333-333333333333";
  const response = await GET(
    new NextRequest(
      `https://server.example/api/account/servers?account=${accountId}`,
    ),
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(mocks.requireUser).toHaveBeenCalledWith({ allowDuringUpdate: true });
  expect(mocks.load).toHaveBeenCalledWith({
    session: expect.objectContaining({ record: expect.any(Object) }),
    localUserId: "local-user-one",
    accountId,
  });
  expect(await response.json()).toEqual({
    success: true,
    data: {
      state: "ready",
      account: { username: "Cloud Alice" },
      servers: [],
    },
  });
});
