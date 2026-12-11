import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  verifyPassword: vi.fn(),
  exportPanelState: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@/server/auth/require-user", () => ({
  requireUser: mocks.requireUser,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ verifyPassword: mocks.verifyPassword }),
}));
vi.mock("../../../../scripts/panel-state.mjs", () => ({
  exportPanelState: mocks.exportPanelState,
}));
vi.mock("@/server/security/log", () => ({
  audit: mocks.audit,
  auditContext: ({ actor }: { actor: unknown }) => ({ actor }),
}));
vi.mock("@/server/security/request", () => ({
  assertWriteRequest: vi.fn(),
  rateLimit: vi.fn(),
}));
import { POST } from "./route";
beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireUser.mockResolvedValue({
    user: { id: "3", username: "admin", panelRole: "super-admin" },
    record: { cloudPanel: { userId: "3" } },
  });
  mocks.verifyPassword.mockResolvedValue(undefined);
  mocks.exportPanelState.mockResolvedValue(Buffer.from("encrypted fixture"));
});
function request() {
  return new NextRequest("https://panel.example.test/api/panel-state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      currentPassword: "private fixture password",
      passphrase: "private fixture recovery passphrase",
    }),
  });
}
it("refuses non-admin export before reading secrets", async () => {
  mocks.requireUser.mockResolvedValue({ user: { id: "4", panelRole: "user" } });
  expect((await POST(request())).status).toBe(403);
  expect(mocks.exportPanelState).not.toHaveBeenCalled();
});
it("requires account password verification before collecting the bundle", async () => {
  mocks.verifyPassword.mockRejectedValue(new Error("fixture password refused"));
  expect((await POST(request())).status).toBeGreaterThanOrEqual(400);
  expect(mocks.exportPanelState).not.toHaveBeenCalled();
});
it("returns a private encrypted download and audits without submitted secrets", async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe("encrypted fixture");
  expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(
    "private fixture",
  );
  expect(mocks.verifyPassword).toHaveBeenCalledOnce();
});
