import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startBackgroundJob,
  listSiteJobs,
  getMcpJob,
  boundedResult,
} from "./background-jobs";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({
  operationStatus: vi.fn(),
}));
vi.mock("@/server/cloudpanel/live-client", () => ({
  getDurableOperationStatus: mocks.operationStatus,
}));

const actor: PanelActor = {
  user: { id: "owner", username: "owner", canCreateSites: true },
  cloudPanel: { cookies: {} },
  authentication: "session",
  credentialId: "session-1",
};
let directory = "";
const input = {
  domain: "site.test",
  siteId: "site-1",
  access: "site" as const,
  kind: "deployment",
  timeoutSeconds: 30,
  cancellable: false,
  idempotencyKey: "request-123",
  request: { branch: "main" },
};
async function finished() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [job] = await listSiteJobs("site-1", "site.test");
    if (job?.finishedAt) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Job did not finish");
}
describe("shared deployment jobs", () => {
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-deployment-jobs-"));
    process.env.PANEL_DATA_DIR = directory;
    mocks.operationStatus.mockReset();
  });
  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });
  it("persists source success and build failure with bounded redacted output", async () => {
    await startBackgroundJob(actor, input, async ({ progress }) => {
      await progress({
        type: "source",
        label: "Files updated",
        status: "succeeded",
        commit: "a".repeat(40),
      });
      return {
        source: { commit: "a".repeat(40) },
        deployment: {
          exitCode: 1,
          steps: [
            {
              label: "Build",
              exitCode: 1,
              output: "token=private-secret\n" + "x".repeat(100_000),
            },
          ],
        },
      };
    });
    const job = await finished();
    expect(job.status).toBe("failed");
    expect(job.progress?.[0].commit).toHaveLength(40);
    const saved = JSON.stringify(job.result);
    expect(saved).toContain("Build");
    expect(saved).toContain("Output truncated");
    expect(saved).not.toContain("private-secret");
    expect(saved.length).toBeLessThan(65_536);
    expect(
      JSON.parse(await readFile(join(directory, "mcp-jobs.json"), "utf8"))
        .jobs[0].status,
    ).toBe("failed");
  });
  it("keeps the final failure after many large successful outputs", () => {
    const result = boundedResult({
      deployment: {
        exitCode: 7,
        steps: Array.from({ length: 11 }, (_, index) => ({
          label: `Step ${index}`,
          exitCode: index === 10 ? 7 : 0,
          output:
            "界".repeat(100_000) +
            (index === 10 ? "Final build diagnostic" : "Success"),
        })),
      },
    }) as {
      deployment: {
        exitCode: number;
        steps: { output: string; exitCode: number }[];
      };
    };
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      65_536,
    );
    expect(result.deployment.steps[10]).toMatchObject({ exitCode: 7 });
    expect(result.deployment.steps[10].output).toContain(
      "Final build diagnostic",
    );
  });
  it("deduplicates submissions and rejects conflicting keys and concurrent jobs", async () => {
    let release!: () => void;
    let calls = 0;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let receivedOperationId = "";
    const job = await startBackgroundJob(actor, input, async ({ operationId }) => {
      receivedOperationId = operationId;
      calls++;
      await pending;
      return {};
    });
    const same = await startBackgroundJob(actor, input, async () => {
      throw new Error("must not execute twice");
    });
    expect(same.id).toBe(job.id);
    await expect(
      startBackgroundJob(
        actor,
        { ...input, request: { branch: "other" } },
        async () => ({}),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      startBackgroundJob(
        actor,
        { ...input, idempotencyKey: "another-request" },
        async () => ({}),
      ),
    ).rejects.toMatchObject({ code: "OPERATION_BUSY" });
    release();
    await finished();
    expect(calls).toBe(1);
    expect(receivedOperationId).toBe(job.id);
    await expect(listSiteJobs("different-site", "site.test")).resolves.toEqual(
      [],
    );
    await expect(
      getMcpJob({ ...actor, authentication: "mcp" }, job.id),
    ).rejects.toMatchObject({ status: 404 });
  });
  it.each(["running", "interrupted"])(
    "keeps a legacy %s outcome unknown without replay",
    async (status) => {
    await writeFile(
      join(directory, "mcp-jobs.json"),
      JSON.stringify({
        jobs: [
          {
            ...input,
            id: "old",
            ownerUserId: actor.user.id,
            credentialId: "connection",
            status,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            logs: [],
          },
        ],
      }),
    );
    const [job] = await listSiteJobs("site-1", "site.test");
    expect(job.status).toBe("unknown");
    expect(job.finishedAt).toBeUndefined();
    expect(job.error).toContain("outcome is unknown");
    },
  );
  it.each([
    {
      name: "successful",
      result: { ok: true, data: { deployment: { exitCode: 0 } } },
      expected: "succeeded",
    },
    {
      name: "failed",
      result: {
        ok: true,
        data: { deployment: { exitCode: 7, steps: [{ exitCode: 7 }] } },
      },
      expected: "failed",
    },
    {
      name: "rejected",
      result: { ok: false, message: "Release health check failed." },
      expected: "failed",
    },
  ])("reconciles a $name completed broker result without replay", async ({ result, expected }) => {
    const createdAt = new Date().toISOString();
    await writeFile(
      join(directory, "mcp-jobs.json"),
      JSON.stringify({
        jobs: [
          {
            ...input,
            id: "11111111-1111-4111-8111-111111111111",
            ownerUserId: actor.user.id,
            credentialId: "connection",
            actorName: actor.user.username,
            durableOperation: true,
            status: "running",
            createdAt,
            updatedAt: createdAt,
            logs: [],
          },
        ],
      }),
    );
    mocks.operationStatus.mockResolvedValue({
      operationId: "11111111-1111-4111-8111-111111111111",
      siteId: "site-1",
      status: "completed",
      result,
    });
    const [job] = await listSiteJobs("site-1", "site.test");
    expect(job.status).toBe(expected);
    expect(job.finishedAt).toBeTruthy();
    expect(mocks.operationStatus).toHaveBeenCalledOnce();
  });
  it.each([
    ["running", { status: "running" }, "running"],
    ["missing", { status: "missing" }, "unknown"],
    ["unknown", { status: "unknown" }, "unknown"],
    ["query failure", new Error("offline"), "unknown"],
  ])("keeps a %s broker outcome unresolved and blocks another job", async (_name, response, expected) => {
    const id = "11111111-1111-4111-8111-111111111111";
    const createdAt = new Date().toISOString();
    await writeFile(
      join(directory, "mcp-jobs.json"),
      JSON.stringify({
        jobs: [
          {
            ...input,
            id,
            ownerUserId: actor.user.id,
            credentialId: "connection",
            actorName: actor.user.username,
            durableOperation: true,
            status: "running",
            createdAt,
            updatedAt: createdAt,
            logs: [],
          },
        ],
      }),
    );
    if (response instanceof Error)
      mocks.operationStatus.mockRejectedValue(response);
    else
      mocks.operationStatus.mockResolvedValue({
        operationId: id,
        siteId: "site-1",
        ...response,
      });
    const [job] = await listSiteJobs("site-1", "site.test");
    expect(job.status).toBe(expected);
    await expect(
      startBackgroundJob(
        actor,
        { ...input, idempotencyKey: "new-request" },
        async () => ({}),
      ),
    ).rejects.toMatchObject({ code: "OPERATION_BUSY" });
  });
  it("stops blocking a website once an unresolved job is past its timeout and grace", async () => {
    const longAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await writeFile(
      join(directory, "mcp-jobs.json"),
      JSON.stringify({
        jobs: [
          {
            ...input,
            id: "11111111-1111-4111-8111-111111111111",
            ownerUserId: actor.user.id,
            credentialId: "connection",
            actorName: actor.user.username,
            durableOperation: true,
            status: "unknown",
            error: "outcome is unknown",
            createdAt: longAgo,
            startedAt: longAgo,
            updatedAt: longAgo,
            logs: [],
          },
        ],
      }),
    );
    const job = await startBackgroundJob(
      actor,
      { ...input, idempotencyKey: "after-expiry" },
      async () => ({}),
    );
    expect(job.status).toBe("queued");
    expect(mocks.operationStatus).not.toHaveBeenCalled();
    const jobs = await listSiteJobs("site-1", "site.test");
    expect(jobs.find((item) => item.id === "11111111-1111-4111-8111-111111111111")?.status).toBe("unknown");
  });
  it("does not rewrite an unchanged unresolved verdict on every poll", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const createdAt = new Date().toISOString();
    await writeFile(
      join(directory, "mcp-jobs.json"),
      JSON.stringify({
        jobs: [
          {
            ...input,
            id,
            ownerUserId: actor.user.id,
            credentialId: "connection",
            actorName: actor.user.username,
            durableOperation: true,
            status: "running",
            createdAt,
            updatedAt: createdAt,
            logs: [],
          },
        ],
      }),
    );
    mocks.operationStatus.mockResolvedValue({ operationId: id, siteId: "site-1", status: "missing" });
    const [first] = await listSiteJobs("site-1", "site.test");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const [second] = await listSiteJobs("site-1", "site.test");
    expect(second.status).toBe("unknown");
    expect(second.updatedAt).toBe(first.updatedAt);
  });
  it("polls an MCP job without rewriting the job store", async () => {
    const mcpActor: PanelActor = { ...actor, authentication: "mcp" };
    const job = await startBackgroundJob(
      mcpActor,
      { ...input, access: undefined, idempotencyKey: "poll-1" },
      async () => ({ ok: true }),
    );
    let current = await getMcpJob(mcpActor, job.id);
    for (let attempt = 0; attempt < 100 && !current.finishedAt; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      current = await getMcpJob(mcpActor, job.id);
    }
    expect(current.status).toBe("succeeded");
    const storeFile = join(directory, "mcp-jobs.json");
    const before = (await stat(storeFile, { bigint: true })).mtimeNs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await getMcpJob(mcpActor, job.id);
    expect((await stat(storeFile, { bigint: true })).mtimeNs).toBe(before);
  });
  it("settles a job as timed out even when its work ignores cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await startBackgroundJob(
        actor,
        { ...input, idempotencyKey: "hung" },
        () => new Promise(() => undefined),
      );
      await vi.advanceTimersByTimeAsync(30_000 + 30_000 + 10);
    } finally {
      vi.useRealTimers();
    }
    const job = await finished();
    expect(job.status).toBe("timed-out");
    expect(job.error).toContain("configured timeout");
  });
});
