import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  CLOUD_INTERFACE_SESSION_COOKIE,
} from "@/lib/cloud-interface-cookie";

const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  requireUser: vi.fn(),
  verifyPassword: vi.fn(),
  loadContext: vi.fn(),
  rateLimit: vi.fn(),
  clientKey: vi.fn(),
}));
vi.mock("@/server/auth/panelavo-sso", () => ({ beginPanelavoSso: mocks.begin }));
vi.mock("@/server/auth/require-user", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ verifyPassword: mocks.verifyPassword }),
}));
vi.mock("@/server/cloud-interface/context", () => ({ loadContext: mocks.loadContext }));
vi.mock("@/server/security/request", () => ({
  assertSecureAuthenticationRequest: vi.fn(),
  assertWriteRequest: vi.fn(),
  clientKey: mocks.clientKey,
  rateLimit: mocks.rateLimit,
}));

import { GET, POST } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.begin.mockResolvedValue({
    authorizationUrl: "https://panelavo.cloud/sso/authorize?state=one",
    state: "state-one",
    maxAge: 600,
  });
  mocks.clientKey.mockReturnValue("local");
  mocks.requireUser.mockResolvedValue({
    user: { id: "user-one", username: "alice", canCreateSites: false },
    record: { cloudPanel: { cookies: {}, usernameHint: "alice" } },
  });
});

it("rejects account linking through GET", async () => {
  const response = await GET(
    new NextRequest("https://server.example/api/auth/panelavo/start?intent=link"),
  );
  expect(response.status).toBe(405);
  expect(mocks.begin).not.toHaveBeenCalled();
});

it("binds a cloud-frame login to the explicit approved context id", async () => {
  const context = {
    id: "context-one",
    userId: "user-one",
    connectionId: "connection-one",
  };
  mocks.loadContext.mockResolvedValue(context);
  const response = await GET(
    new NextRequest("https://server.example/api/auth/panelavo/start?context=context-one"),
  );
  expect(response.status).toBe(307);
  expect(mocks.rateLimit).toHaveBeenCalledWith(
    "panelavo-sso-login:local",
    30,
    15 * 60_000,
  );
  expect(mocks.begin).toHaveBeenCalledWith({ intent: "login", context });
});

it("binds a top-level login to the selected connection and clears only stale cloud cookies", async () => {
  const connectionId = "11111111-1111-4111-8111-111111111111";
  const response = await GET(
    new NextRequest(
      `https://server.example/api/auth/panelavo/start?connection=${connectionId}`,
      {
        headers: {
          cookie:
            `${CLOUD_INTERFACE_CONTEXT_COOKIE}=stale-context; ` +
            `${CLOUD_INTERFACE_SESSION_COOKIE}=stale-session; ` +
            "server_panel_session=ordinary-session",
        },
      },
    ),
  );

  expect(response.status).toBe(307);
  expect(mocks.begin).toHaveBeenCalledWith({
    intent: "login",
    connectionId,
  });
  const setCookie = response.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain(`${CLOUD_INTERFACE_CONTEXT_COOKIE}=`);
  expect(setCookie).toContain(`${CLOUD_INTERFACE_SESSION_COOKIE}=`);
  expect(setCookie).toContain("Partitioned");
  expect(setCookie).not.toContain("server_panel_session");
});

it("rejects an invalid selected connection before starting SSO", async () => {
  const response = await GET(
    new NextRequest(
      "https://server.example/api/auth/panelavo/start?connection=not-a-uuid",
    ),
  );

  expect(response.status).toBe(400);
  expect(mocks.begin).not.toHaveBeenCalled();
});

it("requires the current local password before starting an explicit link", async () => {
  const request = new NextRequest("https://server.example/api/auth/panelavo/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: "local-secret" }),
  });
  const response = await POST(request);
  expect(response.status).toBe(200);
  expect(mocks.verifyPassword).toHaveBeenCalledWith(
    { cookies: {}, usernameHint: "alice" },
    "local-secret",
  );
  expect(mocks.begin).toHaveBeenCalledWith({
    intent: "link",
    localUser: expect.objectContaining({ id: "user-one" }),
  });
});
