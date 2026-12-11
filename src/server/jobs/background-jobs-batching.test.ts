import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const saves = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/server/cloudpanel/live-client", () => ({
  getDurableOperationStatus: vi.fn(),
}));
vi.mock("@/server/storage/json-store", async () => {
  const actual = await vi.importActual<typeof import("@/server/storage/json-store")>(
    "@/server/storage/json-store",
  );
  return {
    ...actual,
    jsonStore: (...args: Parameters<typeof actual.jsonStore>) => {
      const store = actual.jsonStore(...args);
      return {
        ...store,
        save: (value: never) => {
          saves.count += 1;
          return store.save(value);
        },
      };
    },
  };
});

import { listSiteJobs, startBackgroundJob } from "./background-jobs";

const actor: PanelActor = {
  user: { id: "owner", username: "owner", canCreateSites: true },
  cloudPanel: { cookies: {} },
  authentication: "session",
  credentialId: "session-1",
};
const input = {
  domain: "site.test",
  siteId: "site-1",
  access: "site" as const,
  kind: "deployment",
  timeoutSeconds: 30,
  cancellable: false,
  idempotencyKey: "request-batching",
  request: {},
};
let directory = "";

async function finished() {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [job] = await listSiteJobs("site-1", "site.test");
    if (job?.finishedAt) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Job did not finish");
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "panelavo-job-batching-"));
  process.env.PANEL_DATA_DIR = directory;
  saves.count = 0;
});
afterEach(async () => {
  delete process.env.PANEL_DATA_DIR;
  await rm(directory, { recursive: true, force: true });
});

describe("background job event batching", () => {
  it("writes a burst of log lines and progress events together, in order", async () => {
    let visibleDuringWork: string[] = [];
    await startBackgroundJob(actor, input, async ({ log, progress }) => {
      for (let line = 0; line < 20; line++) await log(`line ${line}`);
      await progress({ type: "step", index: 0, label: "Build", status: "running" });
      await progress({ type: "step", index: 0, label: "Build", status: "succeeded" });
      // A reader sees buffered events at once, without waiting for the timer.
      const [job] = await listSiteJobs("site-1", "site.test");
      visibleDuringWork = job.logs.map((entry) => entry.message);
      return { ok: true };
    });
    const job = await finished();

    expect(visibleDuringWork).toEqual(expect.arrayContaining(["line 0", "line 19"]));
    const messages = job.logs.map((entry) => entry.message);
    const lines = messages.filter((message) => message.startsWith("line "));
    expect(lines).toEqual(Array.from({ length: 20 }, (_, line) => `line ${line}`));
    expect(messages.indexOf("line 19")).toBeLessThan(
      messages.findIndex((message) => message.includes("finished successfully")),
    );
    expect(job.progress).toEqual([
      expect.objectContaining({ label: "Build", status: "succeeded" }),
    ]);
    // Create, start, one flush, finish (+ at most a few poll-time flushes),
    // instead of one write per event (22 more).
    expect(saves.count).toBeLessThanOrEqual(6);
  });

  it("flushes buffered events on its own after a short delay", async () => {
    const { JOB_EVENT_FLUSH_MS } = await import("./background-jobs");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await startBackgroundJob(actor, { ...input, idempotencyKey: "request-timer" }, async ({ log }) => {
      await log("waiting for input");
      await held;
      return { ok: true };
    });
    await new Promise((resolve) => setTimeout(resolve, JOB_EVENT_FLUSH_MS + 100));
    const { readFile } = await import("node:fs/promises");
    const stored = JSON.parse(await readFile(join(directory, "mcp-jobs.json"), "utf8"));
    expect(stored.jobs[0].logs.map((entry: { message: string }) => entry.message)).toContain(
      "waiting for input",
    );
    release();
    await finished();
  });
});
