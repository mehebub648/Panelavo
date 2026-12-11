import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  load: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({
  requireUser: mocks.requireUser,
}));
vi.mock("@/server/auth/panelavo-account-servers", () => ({
  loadPanelavoAccountServers: mocks.load,
  updatePanelavoAccountServerLabel: mocks.update,
}));

import { GET, POST } from "./route";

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
  mocks.update.mockResolvedValue({ label: "Server 1" });
});

const connectionId = "22222222-2222-4222-8222-222222222222";
function labelRequest(body: unknown, extra: Record<string, string> = {}) {
  return new NextRequest("https://server.example/api/account/servers", {
    method: "POST",
    headers: {
      host: "server.example",
      origin: "https://server.example",
      "content-type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

it("edits only a label through the authenticated local account", async () => {
  const response = await POST(
    labelRequest({ connectionId, label: "Server 1" }),
  );
  expect(response.status).toBe(200);
  expect(mocks.update).toHaveBeenCalledWith(
    expect.objectContaining({
      localUserId: "local-user-one",
      connectionId,
      label: "Server 1",
    }),
  );
  expect(await response.json()).toEqual({
    success: true,
    data: { label: "Server 1" },
  });
});

it("rejects cross-origin label requests before authentication or Cloud access", async () => {
  const response = await POST(
    labelRequest(
      { connectionId, label: "Server 1" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    ),
  );
  expect(response.status).toBe(403);
  expect(mocks.requireUser).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});

it("rejects attempts to change server origin, identity or permissions through the label route", async () => {
  const response = await POST(
    labelRequest({
      connectionId,
      label: "Server 1",
      origin: "https://other.example",
      role: "admin",
    }),
  );
  expect(response.status).toBe(400);
  expect(mocks.update).not.toHaveBeenCalled();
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
