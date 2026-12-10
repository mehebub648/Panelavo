import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AppError } from "@/server/cloudpanel/errors";

const mocks = vi.hoisted(() => ({ requireUser: vi.fn(), report: vi.fn(), actor: vi.fn() }));
vi.mock("@/server/auth/require-user", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/server/auth/site-access", () => ({ panelActorFromSession: mocks.actor }));
vi.mock("@/server/feedback/report", () => ({ reportPanelavoIssue: mocks.report }));

import { POST } from "./route";

const session = { id: "session-1", user: { id: "42" } };
const actor = { user: session.user, authentication: "session" };
const report = { category: "improvement", title: "Show recovery guidance", description: "Add the next supported recovery action to the error." };

function request(body = JSON.stringify(report), headers: Record<string, string> = {}) {
  return new NextRequest("https://panel.example/api/feedback", {
    method: "POST", headers: { "content-type": "application/json", host: "panel.example", ...headers }, body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireUser.mockResolvedValue(session);
  mocks.actor.mockReturnValue(actor);
  mocks.report.mockResolvedValue({ reportId: "report-1", status: "received" });
});

it("forwards a signed-in user's report through the common actor service", async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, data: { reportId: "report-1", status: "received" } });
  expect(mocks.actor).toHaveBeenCalledWith(session);
  expect(mocks.report).toHaveBeenCalledWith(actor, report);
});

it("rejects unauthenticated feedback before reading or forwarding it", async () => {
  mocks.requireUser.mockRejectedValue(new AppError("SESSION_EXPIRED", "Sign in.", 401));
  expect((await POST(request())).status).toBe(401);
  expect(mocks.report).not.toHaveBeenCalled();
});

it("rejects cross-origin submissions", async () => {
  expect((await POST(request(undefined, { origin: "https://foreign.example" }))).status).toBe(403);
  expect(mocks.requireUser).not.toHaveBeenCalled();
  expect(mocks.report).not.toHaveBeenCalled();
});

it("rejects invalid JSON", async () => {
  expect((await POST(request("{"))).status).toBe(400);
  expect(mocks.report).not.toHaveBeenCalled();
});

it("bounds the incoming body even without a Content-Length header", async () => {
  expect((await POST(request("x".repeat(96 * 1024 + 1)))).status).toBe(413);
  expect(mocks.report).not.toHaveBeenCalled();
});
