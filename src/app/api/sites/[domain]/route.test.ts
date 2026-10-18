import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/cloudpanel/errors";

const dependencies = vi.hoisted(() => ({
  requireUser: vi.fn(),
  panelActorFromSession: vi.fn(),
  updateManagedSite: vi.fn(),
  deleteManagedSite: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/schemas/sites", () => ({
  updateSiteSchema: { parse: (value: unknown) => value },
}));
vi.mock("@/server/auth/require-user", () => ({
  requireUser: dependencies.requireUser,
}));
vi.mock("@/server/auth/site-access", () => ({
  panelActorFromSession: dependencies.panelActorFromSession,
}));
vi.mock("@/server/sites/site-service", () => ({
  updateManagedSite: dependencies.updateManagedSite,
  deleteManagedSite: dependencies.deleteManagedSite,
}));
vi.mock("@/server/network/server-ip", () => ({
  getRequestServerPublicIp: vi.fn().mockResolvedValue("192.0.2.10"),
}));
vi.mock("@/server/security/request", () => ({ assertWriteRequest: vi.fn() }));
vi.mock("@/server/security/log", () => ({
  audit: dependencies.audit,
  auditContext: (value: unknown) => value,
}));

import { DELETE, PATCH } from "./route";

const session = {
  id: "session-1",
  user: { id: "user-1", username: "manager", panelRole: "manager" },
  record: { cloudPanel: { usernameHint: "manager" } },
};

function patch(body: Record<string, unknown>) {
  return PATCH(
    new NextRequest("https://panel.example.test/api/sites/example.test", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ domain: "example.test" }) },
  );
}

function remove() {
  return DELETE(
    new NextRequest("https://panel.example.test/api/sites/example.test", {
      method: "DELETE",
    }),
    { params: Promise.resolve({ domain: "example.test" }) },
  );
}

describe("browser site mutation audit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.requireUser.mockResolvedValue(session);
    dependencies.panelActorFromSession.mockReturnValue({ user: session.user });
    dependencies.updateManagedSite.mockResolvedValue({
      domain: "example.test",
    });
    dependencies.deleteManagedSite.mockResolvedValue({ deleted: true });
  });

  it("records update success without copying submitted settings", async () => {
    expect(
      (await patch({ domain: "renamed.test", password: "private" })).status,
    ).toBe(200);
    expect(dependencies.audit).toHaveBeenCalledWith(
      "sites.updated",
      "success",
      expect.objectContaining({
        actor: session.user,
        target: { type: "site", id: "example.test" },
        details: { channel: "browser", credentialId: "session-1" },
      }),
    );
    expect(JSON.stringify(dependencies.audit.mock.calls)).not.toContain(
      "private",
    );
  });

  it("records a denied deletion as a failure", async () => {
    dependencies.deleteManagedSite.mockRejectedValue(
      new AppError("FORBIDDEN", "Denied.", 403),
    );

    expect((await remove()).status).toBe(403);
    expect(dependencies.audit).toHaveBeenCalledWith(
      "sites.deleted",
      "failure",
      expect.objectContaining({
        target: { type: "site", id: "example.test" },
        details: expect.objectContaining({
          channel: "browser",
          credentialId: "session-1",
        }),
      }),
    );
  });
});
