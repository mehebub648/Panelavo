import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({ registration: vi.fn(), rateLimit: vi.fn() }));
vi.mock("@/server/registration/store", () => ({ loadRegistrationState: mocks.registration }));
vi.mock("@/server/registration/client", () => ({ REGISTRY_ORIGIN: "https://panelavo.cloud" }));
vi.mock("@/server/security/request", () => ({ rateLimit: mocks.rateLimit }));

import { deliverWaitingReports, issueReportSchema, reportPanelavoIssue } from "./report";
import { listSavedReports } from "./store";

const actor: PanelActor = {
  user: { id: "42", username: "alice", panelRole: "user", canCreateSites: false },
  cloudPanel: { cookies: {} }, authentication: "mcp", credentialId: "grant-1",
};
const report = { category: "bug", title: "Action failed", description: "The schema-valid action returned an unexpected error." };
const receipt = { reportId: "d95d2d28-38c5-419d-ac37-f406834d8c4d", category: "bug", createdAt: "2026-11-14T00:00:00.000Z", duplicate: false, status: "received" };
const registration = { enabled: true, installationId: "d95d2d28-38c5-419d-ac37-f406834d8c4e", token: "private-installation-token", lastSuccessfulReportAt: "2026-11-13T00:00:00.000Z" };

let directory: string;
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.registration.mockResolvedValue({ ...registration });
  directory = await mkdtemp(join(tmpdir(), "ai-reports-"));
  process.env.PANEL_DATA_DIR = directory;
});
afterEach(async () => {
  vi.useRealTimers();
  delete process.env.PANEL_DATA_DIR;
  await rm(directory, { recursive: true, force: true });
});

describe("native Panelavo feedback", () => {
  it.each(["bug", "limitation", "improvement"])("accepts the %s category", (category) => {
    expect(issueReportSchema.parse({ ...report, category }).category).toBe(category);
  });

  it.each([
    { category: "other" }, { title: " " }, { title: "x".repeat(161) },
    { description: "x".repeat(4001) }, { steps: "x".repeat(2001) },
    { toolName: "shell" }, { version: "forged" }, { serverId: registration.installationId },
  ])("rejects invalid or caller-controlled metadata %j", (extra) => {
    expect(() => issueReportSchema.parse({ ...report, ...extra })).toThrow();
  });

  it.each([
    { enabled: false }, { installationId: undefined }, { token: undefined },
    { lastSuccessfulReportAt: undefined }, { pendingCode: "pending" }, { pendingCleanup: "erase" },
  ])("keeps the report on this panel without active Cloud registration %j", async (extra) => {
    mocks.registration.mockResolvedValue({ ...registration, ...extra });
    const fetcher = vi.fn<typeof fetch>();
    await expect(reportPanelavoIssue(actor, report, fetcher)).resolves.toMatchObject({ status: "saved", duplicate: false, message: expect.stringMatching(/does not share/) });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await listSavedReports()).toMatchObject([{ delivery: "local", username: "alice", fields: { title: report.title } }]);
    // Connecting to the Cloud later does not send what was kept private.
    mocks.registration.mockResolvedValue({ ...registration });
    await deliverWaitingReports(fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("forwards sanitized feedback to the fixed Cloud endpoint and returns only its receipt", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(receipt));
    const secrets = ["header-value", "cookie-value", "second-cookie", "bearer-value", "env-value", "password-value", "private-key-value", "sk-proj-abcdefghijklmnop", "url-password", "ghp_abcdefghijklmnop", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature", "YmFzaWMtc2VjcmV0", "database-password", "unclosed-key"];
    const description = [
      "Authorization: header-value", "Cookie: cookie-value; session=second-cookie", "Bearer bearer-value",
      "OPENAI_API_KEY=env-value", "password=password-value",
      "-----BEGIN PRIVATE KEY-----\nprivate-key-value\n-----END PRIVATE KEY-----",
      "sk-proj-abcdefghijklmnop", "https://user:url-password@example.com/path",
      "ghp_abcdefghijklmnop", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature", "Basic YmFzaWMtc2VjcmV0",
      "postgres://user:database-password@example.com/database",
      "-----BEGIN RSA PRIVATE KEY-----\nunclosed-key",
    ].join("\n");
    await expect(reportPanelavoIssue(actor, { ...report, description, client: "Codex" }, fetcher)).resolves.toMatchObject({ reportId: receipt.reportId, status: "received", duplicate: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe(`https://panelavo.cloud/api/v1/installations/${registration.installationId}/feedback`);
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: `Bearer ${registration.token}` } });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ category: "bug", client: "Codex", version: expect.any(String) });
    for (const secret of secrets) expect(body.description).not.toContain(secret);
    expect(JSON.stringify(body)).not.toContain(registration.token);
    expect(JSON.stringify(body)).not.toContain(actor.user.username);
    const saved = JSON.stringify(await listSavedReports());
    for (const secret of secrets) expect(saved).not.toContain(secret);
    expect(mocks.rateLimit).toHaveBeenCalledWith("feedback:42", 20, 60 * 60_000);
  });

  it.each([
    () => Promise.resolve(Response.json({})),
    () => Promise.resolve(Response.json({ ...receipt, category: "limitation" })),
    () => Promise.resolve(new Response("busy", { status: 429 })),
    () => Promise.resolve(new Response("remote secret detail", { status: 500 })),
    () => Promise.reject(new Error("private remote details")),
  ])("saves an undelivered report and sends it later (case %#)", async (reply) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(reply as typeof fetch);
    const first = await reportPanelavoIssue(actor, report, fetcher);
    expect(first).toMatchObject({ status: "saved", message: expect.stringMatching(/sent to Panelavo automatically/) });
    expect(JSON.stringify(first)).not.toMatch(/remote/);
    // Submitting it again neither files nor sends a second copy.
    await expect(reportPanelavoIssue(actor, report, fetcher)).resolves.toMatchObject({ reportId: first.reportId, duplicate: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    fetcher.mockResolvedValue(Response.json(receipt));
    await deliverWaitingReports(fetcher);
    await deliverWaitingReports(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await listSavedReports()).toMatchObject([{ delivery: "sent", cloudReportId: receipt.reportId }]);
  });

  it("stops after a refusal and gives up on old reports", async () => {
    const refused = vi.fn<typeof fetch>().mockResolvedValue(new Response("no", { status: 403 }));
    await expect(reportPanelavoIssue(actor, report, refused)).resolves.toMatchObject({ status: "saved" });
    await deliverWaitingReports(refused);
    expect(refused).toHaveBeenCalledTimes(1);

    const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    await reportPanelavoIssue(actor, { ...report, title: "Other" }, offline);
    vi.useFakeTimers({ now: Date.now() + 15 * 86_400_000, toFake: ["Date"] });
    await deliverWaitingReports(offline);
    expect(offline).toHaveBeenCalledTimes(1);
    expect((await listSavedReports()).map((item) => item.delivery)).toEqual(["local", "local"]);
  });
});
