import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getRegistration: vi.fn(),
  enableRegistration: vi.fn(),
  disconnectRegistration: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({ requireUser: dependencies.requireUser }));
vi.mock("@/server/registration/client", () => ({
  getRegistration: dependencies.getRegistration,
  enableRegistration: dependencies.enableRegistration,
  disconnectRegistration: dependencies.disconnectRegistration,
}));
vi.mock("@/server/security/log", () => ({ audit: dependencies.audit }));

import { GET, PUT } from "./route";

function request(body: unknown) {
  return new NextRequest("https://panel.example.test/api/registration", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      origin: "https://panel.example.test",
      host: "panel.example.test",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify(body),
  });
}

describe("registration route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.requireUser.mockResolvedValue({
      user: { id: "1", username: "owner", panelRole: "super-admin" },
    });
    dependencies.enableRegistration.mockResolvedValue({ enabled: true, status: "connected" });
  });

  it("is available only to super administrators", async () => {
    dependencies.requireUser.mockResolvedValue({ user: { panelRole: "manager" } });
    expect((await GET()).status).toBe(403);
    expect(dependencies.getRegistration).not.toHaveBeenCalled();
  });

  it("accepts the exact enrollment shape", async () => {
    const response = await PUT(request({
      action: "enable",
      code: "ABCD-EFGH-JKLM",
      label: "Acme",
    }));
    expect(response.status).toBe(200);
    expect(dependencies.enableRegistration).toHaveBeenCalledWith({
      code: "ABCD-EFGH-JKLM",
    });
  });

  it("rejects unknown fields and malformed enrollment codes", async () => {
    await PUT(request({
      action: "enable",
      code: "not-a-code",
      label: "Acme",
      serverUrl: "https://private.example",
    }));
    expect(dependencies.enableRegistration).not.toHaveBeenCalled();
  });

  it("maps disconnect and erase to distinct remote behavior", async () => {
    dependencies.disconnectRegistration.mockResolvedValue({ enabled: false, status: "off" });
    await PUT(request({ action: "disconnect" }));
    await PUT(request({ action: "erase" }));
    expect(dependencies.disconnectRegistration).toHaveBeenNthCalledWith(1, false);
    expect(dependencies.disconnectRegistration).toHaveBeenNthCalledWith(2, true);
  });

  it("does not audit a failed cloud erasure as completed", async () => {
    dependencies.disconnectRegistration.mockResolvedValue({
      enabled: false,
      status: "cleanup-pending",
      pendingCleanup: "erase",
      error: "Cloud cleanup needs a retry.",
    });
    await PUT(request({ action: "erase" }));
    expect(dependencies.audit).toHaveBeenCalledWith(
      "registration.erase_pending",
      "failure",
      expect.objectContaining({ actor: expect.any(Object) }),
    );
  });
});
