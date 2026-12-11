import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AppError } from "@/server/cloudpanel/errors";

const dependencies = vi.hoisted(() => ({
  assertCloudInterfaceAuthenticationAllowed: vi.fn(),
  createSession: vi.fn(),
  destroySession: vi.fn(),
  login: vi.fn(),
}));

vi.mock("@/server/auth/session", () => ({
  assertCloudInterfaceAuthenticationAllowed:
    dependencies.assertCloudInterfaceAuthenticationAllowed,
  createSession: dependencies.createSession,
  destroySession: dependencies.destroySession,
  TWO_FACTOR_CHALLENGE_SECONDS: 600,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ login: dependencies.login }),
}));
vi.mock("@/server/security/log", () => ({ audit: vi.fn() }));
vi.mock("@/server/security/request", () => ({
  assertWriteRequest: vi.fn(),
  assertSecureAuthenticationRequest: vi.fn(),
  clientKey: vi.fn().mockReturnValue("test"),
  rateLimit: vi.fn(),
}));

import { POST } from "./route";

beforeEach(() => vi.resetAllMocks());

it("does not send credentials to CloudPanel before cloud framing is approved", async () => {
  dependencies.assertCloudInterfaceAuthenticationAllowed.mockRejectedValue(
    new AppError(
      "FORBIDDEN",
      "Approve this Panelavo Cloud connection before signing in.",
      403,
    ),
  );

  const response = await POST(
    new NextRequest("https://server.example/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "secret" }),
    }),
  );

  expect(response.status).toBe(403);
  expect(dependencies.destroySession).not.toHaveBeenCalled();
  expect(dependencies.login).not.toHaveBeenCalled();
});
