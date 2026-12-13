import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSchedulerProgress,
  trackSchedulerCycle,
} from "./scheduler-progress";

describe("scheduler progress", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-scheduler-progress-"));
    process.env.PANEL_DATA_DIR = directory;
  });

  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });

  it("records running only while actual work is pending, then records success", async () => {
    let finish!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cycle = trackSchedulerCycle(
      "backups",
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
          started();
        }),
    );

    await entered;
    expect(
      (await getSchedulerProgress()).find((item) => item.name === "backups"),
    ).toMatchObject({ status: "running", lastAttemptAt: expect.any(String) });
    const running = (await getSchedulerProgress()).find(
      (item) => item.name === "backups",
    )!;
    expect(
      (
        await getSchedulerProgress(
          new Date(new Date(running.lastAttemptAt!).getTime() + 30 * 60_000),
        )
      ).find((item) => item.name === "backups"),
    ).toMatchObject({ status: "running" });
    expect(
      (
        await getSchedulerProgress(
          new Date(
            new Date(running.lastAttemptAt!).getTime() + 35 * 60_000 + 1,
          ),
        )
      ).find((item) => item.name === "backups"),
    ).toMatchObject({ status: "stale" });

    finish();
    await cycle;
    expect(
      (await getSchedulerProgress()).find((item) => item.name === "backups"),
    ).toMatchObject({ status: "healthy", lastSuccessAt: expect.any(String) });
  });

  it("records failures without persisting the thrown message and becomes stale", async () => {
    await expect(
      trackSchedulerCycle("monitoring", async () => {
        throw new Error("secret host detail");
      }),
    ).rejects.toThrow("secret host detail");
    expect(
      (await getSchedulerProgress()).find((item) => item.name === "monitoring"),
    ).toMatchObject({ status: "failed", lastFailureAt: expect.any(String) });
    expect(
      await readFile(join(directory, "scheduler-progress.json"), "utf8"),
    ).not.toContain("secret host detail");

    await trackSchedulerCycle("backups", async () => undefined);
    const state = (await getSchedulerProgress()).find(
      (item) => item.name === "backups",
    )!;
    const staleAt = new Date(
      new Date(state.lastSuccessAt!).getTime() + 5 * 60_000 + 1,
    );
    expect(
      (await getSchedulerProgress(staleAt)).find(
        (item) => item.name === "backups",
      ),
    ).toMatchObject({ status: "stale" });
  });
});

describe("scheduler progress persistence", () => {
  it("rewrites the file only for changes that matter after a restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "panelavo-progress-io-"));
    process.env.PANEL_DATA_DIR = directory;
    const file = join(directory, "scheduler-progress.json");
    try {
      await trackSchedulerCycle("database-gateway", async () => undefined);
      const first = await readFile(file, "utf8");
      expect(first).toContain("database-gateway");
      expect(first).not.toContain("runningSince");

      // A second healthy cycle inside the flush window stays in memory.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await trackSchedulerCycle("database-gateway", async () => undefined);
      expect(await readFile(file, "utf8")).toBe(first);

      // A failure is written at once.
      await trackSchedulerCycle("database-gateway", async () => {
        throw new Error("down");
      }).catch(() => undefined);
      expect(await readFile(file, "utf8")).toContain("lastFailureAt");
      expect(
        (await getSchedulerProgress()).find(
          (item) => item.name === "database-gateway",
        ),
      ).toMatchObject({ status: "failed" });
    } finally {
      delete process.env.PANEL_DATA_DIR;
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("scheduler outcomes in the same millisecond", () => {
  it("still records a failure right after a success", async () => {
    const directory = await mkdtemp(join(tmpdir(), "panelavo-progress-ms-"));
    process.env.PANEL_DATA_DIR = directory;
    vi.useFakeTimers({ now: Date.parse("2026-12-14T00:00:00.000Z") });
    try {
      await trackSchedulerCycle("storage-hygiene", async () => undefined);
      await trackSchedulerCycle("storage-hygiene", async () => {
        throw new Error("down");
      }).catch(() => undefined);
      expect(
        await readFile(join(directory, "scheduler-progress.json"), "utf8"),
      ).toContain("lastFailureAt");
      expect(
        (await getSchedulerProgress()).find(
          (item) => item.name === "storage-hygiene",
        ),
      ).toMatchObject({ status: "failed" });
    } finally {
      vi.useRealTimers();
      delete process.env.PANEL_DATA_DIR;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
