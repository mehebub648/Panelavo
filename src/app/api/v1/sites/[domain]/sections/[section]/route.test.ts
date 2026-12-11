import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/cloudpanel/errors";

const dependencies = vi.hoisted(() => ({
  authenticateApiToken: vi.fn(),
  manageSiteSectionForActor: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/server/auth/api-tokens", () => ({
  authenticateApiToken: dependencies.authenticateApiToken,
}));
vi.mock("@/server/sites/site-section-service", () => ({
  getSiteSectionForActor: vi.fn(),
  manageSiteSectionForActor: dependencies.manageSiteSectionForActor,
}));
vi.mock("@/server/security/log", () => ({
  audit: dependencies.audit,
  auditContext: (value: unknown) => value,
}));
vi.mock("@/server/security/request", () => ({ rateLimit: vi.fn() }));

import { POST } from "./route";

const tokenActor = {
  id: "token-1",
  user: { id: "user-1", username: "operator", panelRole: "manager" },
  cloudPanel: { cookies: {}, usernameHint: "operator", cliAuthenticated: true },
  scopes: ["sites:write"],
};

function post(body: Record<string, unknown>) {
  return POST(
    new NextRequest(
      "https://panel.example.test/api/v1/sites/example.test/sections/env",
      {
        method: "POST",
        headers: {
          authorization: "Bearer private-token",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    ),
    { params: Promise.resolve({ domain: "example.test", section: "env" }) },
  );
}

describe("automation API section mutation audit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.authenticateApiToken.mockResolvedValue(tokenActor);
    dependencies.manageSiteSectionForActor.mockResolvedValue({ saved: true });
  });

  it("records matching safe metadata for an API mutation", async () => {
    expect(
      (
        await post({
          action: "save",
          values: { PRIVATE_TOKEN: "must-not-be-audited" },
        })
      ).status,
    ).toBe(200);
    expect(dependencies.audit).toHaveBeenCalledWith(
      "sites.section.mutated",
      "success",
      expect.objectContaining({
        actor: tokenActor.user,
        target: { type: "site", id: "example.test" },
        details: {
          channel: "api",
          credentialId: "token-1",
          section: "env",
        },
      }),
    );
    expect(JSON.stringify(dependencies.audit.mock.calls)).not.toContain(
      "must-not-be-audited",
    );
    expect(JSON.stringify(dependencies.audit.mock.calls)).not.toContain(
      "private-token",
    );
  });

  it("records service failures with the same target and credential", async () => {
    dependencies.manageSiteSectionForActor.mockRejectedValue(
      new AppError("FORBIDDEN", "Denied.", 403),
    );

    expect((await post({ action: "save" })).status).toBe(403);
    expect(dependencies.audit).toHaveBeenCalledWith(
      "sites.section.mutated",
      "failure",
      expect.objectContaining({
        target: { type: "site", id: "example.test" },
        details: expect.objectContaining({
          channel: "api",
          credentialId: "token-1",
          section: "env",
        }),
      }),
    );
  });
});
