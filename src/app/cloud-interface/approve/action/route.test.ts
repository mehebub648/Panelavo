import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  CLOUD_INTERFACE_SESSION_COOKIE,
} from "@/lib/cloud-interface-cookie";

const dependencies = vi.hoisted(() => ({
  approveContext: vi.fn(),
  discardContext: vi.fn(),
  discardSession: vi.fn(),
  resolveContext: vi.fn(),
  verifyToken: vi.fn(),
  panelDomain: vi.fn(),
}));

vi.mock("@/server/auth/session", () => ({
  discardCloudInterfaceSession: dependencies.discardSession,
}));
vi.mock("@/server/cloud-interface/approval", () => ({
  verifyCloudInterfaceApprovalToken: dependencies.verifyToken,
}));
vi.mock("@/server/cloud-interface/context", () => ({
  approveCloudInterfaceContext: dependencies.approveContext,
  discardCloudInterfaceContext: dependencies.discardContext,
  resolveCloudInterfaceContextForApproval: dependencies.resolveContext,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: dependencies.panelDomain,
}));

import { POST } from "./route";

const context = {
  id: "context-one",
  userId: "user-one",
  username: "alice",
  grantId: "grant-one",
  cloudBinding: "a".repeat(64),
  expiresAt: Date.now() + 60_000,
};

function approvalRequest(
  decision: "approve" | "deny",
  options: { origin?: string; token?: string } = {},
) {
  return new Request("https://server.example/cloud-interface/approve/action", {
    method: "POST",
    headers: {
      origin: options.origin ?? "https://server.example",
      cookie:
        `${CLOUD_INTERFACE_CONTEXT_COOKIE}=signed-context; ` +
        "server_panel_session=ordinary-session",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      csrfToken: options.token ?? "valid-token",
      decision,
    }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  dependencies.panelDomain.mockReturnValue("server.example");
  dependencies.resolveContext.mockResolvedValue(context);
  dependencies.verifyToken.mockReturnValue(true);
  dependencies.approveContext.mockResolvedValue({
    ...context,
    approvedAt: Date.now(),
  });
});

describe("cloud interface approval action", () => {
  it("rejects a foreign origin before reading the context", async () => {
    const response = await POST(
      approvalRequest("approve", { origin: "https://attacker.example" }),
    );

    expect(response.status).toBe(403);
    expect(dependencies.resolveContext).not.toHaveBeenCalled();
    expect(dependencies.approveContext).not.toHaveBeenCalled();
  });

  it("rejects an invalid CSRF token without changing context or sessions", async () => {
    dependencies.verifyToken.mockReturnValue(false);
    const response = await POST(
      approvalRequest("approve", { token: "invalid-token" }),
    );

    expect(response.status).toBe(403);
    expect(dependencies.approveContext).not.toHaveBeenCalled();
    expect(dependencies.discardContext).not.toHaveBeenCalled();
    expect(dependencies.discardSession).not.toHaveBeenCalled();
  });

  it("rejects a context whose grant was already revoked", async () => {
    dependencies.resolveContext.mockResolvedValue(null);
    const response = await POST(approvalRequest("approve"));

    expect(response.status).toBe(403);
    expect(dependencies.verifyToken).not.toHaveBeenCalled();
    expect(dependencies.approveContext).not.toHaveBeenCalled();
  });

  it("fails closed when the context is revoked during approval", async () => {
    dependencies.approveContext.mockResolvedValue(null);
    const response = await POST(approvalRequest("approve"));

    expect(response.status).toBe(403);
    expect(dependencies.approveContext).toHaveBeenCalledWith(context.id);
  });

  it("records approval and redirects to native login without creating a cookie", async () => {
    const response = await POST(approvalRequest("approve"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "https://server.example/login?returnTo=/sites",
    );
    expect(dependencies.approveContext).toHaveBeenCalledWith(context.id);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(dependencies.discardSession).not.toHaveBeenCalled();
  });

  it("denies by discarding the context and embedded session and clears only cloud cookies", async () => {
    const response = await POST(approvalRequest("deny"));

    expect(response.status).toBe(303);
    expect(dependencies.discardContext).toHaveBeenCalledWith(context.id);
    expect(dependencies.discardSession).toHaveBeenCalledOnce();
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${CLOUD_INTERFACE_CONTEXT_COOKIE}=`);
    expect(setCookie).toContain(`${CLOUD_INTERFACE_SESSION_COOKIE}=`);
    expect(setCookie).not.toContain("server_panel_session");
  });
});
