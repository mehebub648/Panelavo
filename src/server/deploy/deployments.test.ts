import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import type { JobWork } from "@/server/jobs/background-jobs";
import {
  getDeploymentSettings,
  saveDeploymentSettings,
  startDeployment,
  listDeployments,
  listDeploymentSummaries,
} from "./deployments";

const mocks = vi.hoisted(() => ({
  user: {
    id: "owner-1",
    username: "admin",
    canCreateSites: true,
    status: true,
  },
  manage: vi.fn(),
  work: undefined as JobWork | undefined,
  jobInput: undefined as Record<string, unknown> | undefined,
  getSection: vi.fn(),
  listJobs: vi.fn(),
  notify: vi.fn(async () => ({ configured: true })),
}));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: mocks.notify,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    listSites: async () => [{ id: "site-1", domain: "site.test" }],
    getCurrentUser: async () => mocks.user,
    getSiteSection: mocks.getSection,
    getSiteSections: async (
      session: unknown,
      domain: string,
      sections: string[],
    ) =>
      Object.fromEntries(
        await Promise.all(
          sections.map(async (section) => [
            section,
            await mocks.getSection(session, domain, section),
          ]),
        ),
      ),
    manageSiteSection: mocks.manage,
  }),
}));
vi.mock("@/server/auth/panel-roles", () => ({
  decorateUser: async (user: unknown) => user,
}));
vi.mock("@/server/auth/session", () => ({
  listUserSessions: async () => [{ id: "session-1" }],
  appSecret: () => "test-secret",
}));
vi.mock("@/server/sites/site-meta", () => ({ getSiteMeta: async () => null }));
vi.mock("@/server/system/storage-hygiene", () => ({
  assertDiskGrowthAllowed: async () => undefined,
}));
vi.mock("@/server/jobs/background-jobs", async (importOriginal) => ({
  executionFailure: (
    await importOriginal<typeof import("@/server/jobs/background-jobs")>()
  ).executionFailure,
  startBackgroundJob: async (
    _actor: unknown,
    input: Record<string, unknown>,
    work: JobWork,
  ) => {
    mocks.jobInput = input;
    mocks.work = work;
    return { id: "job-1", status: "queued" };
  },
  listSiteJobs: (...args: unknown[]) => mocks.listJobs(...args),
}));

const actor: PanelActor = {
  user: { id: "owner-1", username: "admin", canCreateSites: true },
  cloudPanel: { cookies: {}, usernameHint: "admin" },
  authentication: "session",
  credentialId: "session-1",
};
let directory = "";
describe("deployment service", () => {
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-deployment-service-"));
    process.env.PANEL_DATA_DIR = directory;
    vi.clearAllMocks();
    mocks.jobInput = undefined;
    mocks.user = {
      id: "owner-1",
      username: "admin",
      canCreateSites: true,
      status: true,
    };
    mocks.manage.mockResolvedValue({ steps: [] });
    mocks.getSection.mockImplementation(async (_session, _domain, section) =>
      section === "git"
        ? { branch: "main" }
        : { groups: [], plan: { id: "compose" } },
    );
  });
  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });
  it("defaults to detected deployment and validates saved custom sequences", async () => {
    expect(await getDeploymentSettings(actor, "site.test")).toMatchObject({
      branch: "main",
      healthPath: "/",
      automationEnabled: false,
      hooks: [],
    });
    const settings = {
      branch: "main",
      healthPath: "/health",
      automationEnabled: false,
      hooks: [{ command: "python-create-venv" }, { command: "python-install" }],
    };
    await saveDeploymentSettings(actor, "site.test", settings);
    expect(mocks.manage).toHaveBeenCalledWith(
      actor.cloudPanel,
      "site.test",
      "actions",
      {
        action: "validate-deployment",
        healthPath: "/health",
        deployOperations: settings.hooks,
      },
    );
    expect(await getDeploymentSettings(actor, "site.test")).toMatchObject(
      settings,
    );
  });
  it("keeps prior settings when sequence validation fails", async () => {
    await saveDeploymentSettings(actor, "site.test", {
      branch: "main",
      hooks: [],
    });
    mocks.manage.mockRejectedValueOnce(new Error("Missing Python environment"));
    await expect(
      saveDeploymentSettings(actor, "site.test", {
        branch: "other",
        hooks: [{ command: "python-install" }],
      }),
    ).rejects.toThrow("Missing Python");
    expect(await getDeploymentSettings(actor, "site.test")).toMatchObject({
      branch: "main",
      hooks: [],
    });
  });
  it("disallows unconfigured automation and branch overrides", async () => {
    await expect(
      startDeployment(
        { ...actor, authentication: "api-token" },
        "site.test",
        { branch: "main", expectedCommit: "a".repeat(40) },
        "request-123",
      ),
    ).rejects.toMatchObject({ status: 403 });
    await saveDeploymentSettings(actor, "site.test", {
      branch: "main",
      hooks: [],
    });
    await expect(
      startDeployment(actor, "site.test", { branch: "other" }, "request-123"),
    ).rejects.toMatchObject({ status: 409 });
  });
  it("revalidates live identity before executing queued work", async () => {
    const queued = await startDeployment(
      actor,
      "site.test",
      { source: "current" },
      "request-123",
    );
    expect(queued.status).toBe("queued");
    mocks.user.id = "replacement-user";
    await expect(
      mocks.work!({
        operationId: "job-1",
        signal: new AbortController().signal,
        progress: async () => undefined,
        log: async () => undefined,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.manage).not.toHaveBeenCalled();
  });
  it("binds a new deployment to the durable broker operation id", async () => {
    await startDeployment(
      actor,
      "site.test",
      { source: "current" },
      "request-123",
    );
    expect(mocks.jobInput).toMatchObject({ durableOperation: true });
    await mocks.work!({
      operationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
      progress: async () => undefined,
      log: async () => undefined,
    });
    expect(mocks.manage).toHaveBeenLastCalledWith(
      actor.cloudPanel,
      "site.test",
      "actions",
      expect.objectContaining({ action: "deployment" }),
      expect.objectContaining({
        operationId: "11111111-1111-4111-8111-111111111111",
      }),
    );
  });
  it("alerts when a deployment fails, and not when it succeeds", async () => {
    const run = () =>
      mocks.work!({
        operationId: "11111111-1111-4111-8111-111111111111",
        signal: new AbortController().signal,
        progress: async () => undefined,
        log: async () => undefined,
      });
    await startDeployment(actor, "site.test", { source: "current" }, "request-ok-1");
    await run();
    expect(mocks.notify).not.toHaveBeenCalled();

    mocks.manage.mockResolvedValueOnce({
      run: {
        exitCode: 1,
        steps: [{ label: "Install dependencies", exitCode: 1 }],
      },
    });
    await startDeployment(actor, "site.test", { source: "current" }, "request-bad-1");
    await run();
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "deployments.failed",
        severity: "critical",
        site: "site.test",
        message: expect.stringContaining(
          "Install dependencies failed. Review the step output before retrying. Started by admin",
        ),
      }),
    );

    mocks.manage.mockRejectedValueOnce(new Error("bridge crashed"));
    await startDeployment(actor, "site.test", { source: "current" }, "request-bad-2");
    await expect(run()).rejects.toThrow("bridge crashed");
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "The deployment failed unexpectedly.",
        ),
      }),
    );
    expect(mocks.notify).toHaveBeenCalledTimes(2);
  });

  it("polls with summaries plus one full job", async () => {
    const full = (id: string, commit: string) => ({
      id,
      kind: "Deploy",
      status: "succeeded",
      createdAt: id,
      finishedAt: id,
      result: { source: { status: "updated", commit }, output: "x".repeat(10_000) },
      progress: [{ type: "step", label: "Build", status: "succeeded", output: "step output" }],
      logs: [{ at: id, message: "log line" }],
    });
    mocks.listJobs.mockResolvedValue([full("new", "b".repeat(40)), full("old", "a".repeat(40))]);

    const latest = await listDeploymentSummaries(actor, "site.test");
    expect(latest.jobs).toEqual([
      expect.objectContaining({ id: "new", status: "succeeded", commit: "b".repeat(40) }),
      expect.objectContaining({ id: "old", commit: "a".repeat(40) }),
    ]);
    const summaries = JSON.stringify(latest.jobs);
    expect(summaries).not.toContain("step output");
    expect(summaries).not.toContain("log line");
    expect(summaries).not.toContain("xxxx");
    expect("detail" in latest && latest.detail?.id).toBe("new");

    const selected = await listDeploymentSummaries(actor, "site.test", "old");
    expect("detail" in selected && selected.detail?.id).toBe("old");
    const missing = await listDeploymentSummaries(actor, "site.test", "trimmed");
    expect("detail" in missing && missing.detail?.id).toBe("new");
  });

  it("keeps the summary view status-only for read-only users", async () => {
    mocks.listJobs.mockResolvedValue([
      { id: "job", kind: "Deploy", status: "failed", createdAt: "today", result: { secret: "private output" } },
    ]);
    const response = await listDeploymentSummaries(
      { ...actor, user: { ...actor.user, canCreateSites: false } },
      "site.test",
      "job",
    );
    expect(JSON.stringify(response)).not.toContain("private");
    expect("detail" in response).toBe(false);
  });

  it("returns status without step output to read-only users", async () => {
    mocks.listJobs.mockResolvedValue([
      {
        id: "job",
        kind: "Deploy",
        status: "failed",
        createdAt: "today",
        result: { secret: "private output" },
        progress: [{ output: "private" }],
      },
    ]);
    const response = await listDeployments(
      { ...actor, user: { ...actor.user, canCreateSites: false } },
      "site.test",
    );
    expect(JSON.stringify(response)).not.toContain("private");
    expect(mocks.listJobs).toHaveBeenCalledWith("site-1", "site.test");
  });
});
