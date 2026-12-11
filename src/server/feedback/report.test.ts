import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({ registration: vi.fn(), rateLimit: vi.fn() }));
vi.mock("@/server/registration/store", () => ({ loadRegistrationState: mocks.registration }));
vi.mock("@/server/registration/client", () => ({ REGISTRY_ORIGIN: "https://panelavo.cloud" }));
vi.mock("@/server/security/request", () => ({ rateLimit: mocks.rateLimit }));

import { issueReportSchema, reportPanelavoIssue } from "./report";

const actor: PanelActor = {
  user: { id: "42", username: "alice", panelRole: "user", canCreateSites: false },
  cloudPanel: { cookies: {} }, authentication: "mcp", credentialId: "grant-1",
};
const report = { category: "bug", title: "Action failed", description: "The schema-valid action returned an unexpected error." };
const receipt = { reportId: "d95d2d28-38c5-419d-ac37-f406834d8c4d", category: "bug", createdAt: "2026-11-14T00:00:00.000Z", duplicate: false, status: "received" };
const registration = { enabled: true, installationId: "d95d2d28-38c5-419d-ac37-f406834d8c4e", token: "private-installation-token", lastSuccessfulReportAt: "2026-11-13T00:00:00.000Z" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.registration.mockResolvedValue({ ...registration });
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
  ])("requires confirmed, active installation registration %j", async (extra) => {
    mocks.registration.mockResolvedValue({ ...registration, ...extra });
    const fetcher = vi.fn<typeof fetch>();
    await expect(reportPanelavoIssue(actor, report, fetcher)).rejects.toMatchObject({ status: 409 });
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
    await expect(reportPanelavoIssue(actor, { ...report, description, client: "Codex" }, fetcher)).resolves.toEqual(receipt);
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
    expect(mocks.rateLimit).toHaveBeenCalledWith("feedback:42", 20, 60 * 60_000);
  });

  it.each([{}, { ...receipt, category: "limitation" }, { ...receipt, reportId: "invalid" }])("rejects invalid receipts %j", async (reply) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(reply));
    await expect(reportPanelavoIssue(actor, report, fetcher)).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/unconfirmed/) });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([403, 429, 500])("reports Cloud HTTP %s without retrying", async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("remote secret detail", { status }));
    await expect(reportPanelavoIssue(actor, report, fetcher)).rejects.toMatchObject({ status: status === 429 ? 429 : 502, message: `Panelavo Cloud did not accept the report (HTTP ${status}).` });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not claim success or retry after an unknown transport outcome", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("private remote details"));
    await expect(reportPanelavoIssue(actor, report, fetcher)).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/could not be confirmed/) });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
