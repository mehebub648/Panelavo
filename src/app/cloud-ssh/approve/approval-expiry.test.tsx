import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/cloudpanel/errors";

const dependencies = vi.hoisted(() => ({
  requireUser: vi.fn(),
  requireUserOrRedirect: vi.fn(),
  panelActorFromSession: vi.fn(),
  decideAuthorization: vi.fn(),
  getApproval: vi.fn(),
  panelDomain: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({
  requireUser: dependencies.requireUser,
  requireUserOrRedirect: dependencies.requireUserOrRedirect,
}));
vi.mock("@/server/auth/site-access", () => ({
  panelActorFromSession: dependencies.panelActorFromSession,
}));
vi.mock("@/server/cloud-ssh", () => ({
  decideCloudSshAuthorization: dependencies.decideAuthorization,
  getCloudSshApproval: dependencies.getApproval,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: dependencies.panelDomain,
}));

import ApprovalPage from "./page";
import { POST } from "./action/route";

const id = "11111111-1111-4111-8111-111111111111";
const token = "a".repeat(43);
const session = { id: "session-one" };
const actor = { user: { id: "user-one", username: "alice" } };

function approvalRequest() {
  return new Request("https://server.example/cloud-ssh/approve/action", {
    method: "POST",
    headers: {
      origin: "https://server.example",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id, token, decision: "approve" }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  dependencies.panelDomain.mockReturnValue("server.example");
  dependencies.requireUser.mockResolvedValue(session);
  dependencies.requireUserOrRedirect.mockResolvedValue(session);
  dependencies.panelActorFromSession.mockReturnValue(actor);
});

describe("expired Cloud SSH approvals", () => {
  it("returns a stale native session to the same-origin continuation without deciding", async () => {
    dependencies.requireUser.mockRejectedValue(
      new AppError("SESSION_EXPIRED", "Sign in again.", 401),
    );

    const response = await POST(approvalRequest());

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `https://server.example/cloud-ssh/continue?id=${id}&token=${token}`,
    );
    expect(dependencies.decideAuthorization).not.toHaveBeenCalled();
  });

  it("fails a stale approval token closed and asks Cloud for a fresh request", async () => {
    dependencies.decideAuthorization.mockRejectedValue(
      new AppError("FORBIDDEN", "This approval is invalid or expired.", 403),
    );

    const response = await POST(approvalRequest());

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "https://server.example/cloud-ssh/approve?expired=1",
    );
    expect(dependencies.decideAuthorization).toHaveBeenCalledOnce();
  });

  it("renders an expired approval recovery page instead of throwing", async () => {
    dependencies.getApproval.mockRejectedValue(
      new AppError("FORBIDDEN", "This approval is invalid or expired.", 403),
    );

    const markup = renderToStaticMarkup(
      await ApprovalPage({
        searchParams: Promise.resolve({ id, token }),
      }),
    );

    expect(markup).toContain("SSH approval expired");
    expect(markup).toContain("No SSH access was granted");
    expect(markup).toContain('href="https://panelavo.cloud/dashboard"');
  });
});
