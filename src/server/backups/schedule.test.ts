import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claimDueBackupSchedules,
  completeBackupSchedule,
  getBackupSchedule,
  retryBackupSchedule,
  saveBackupSchedule,
  scheduledSlot,
} from "./schedule";

describe("backup schedules", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-backup-schedule-"));
    process.env.PANEL_DATA_DIR = directory;
  });

  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });

  it("finds the most recent daily and weekly UTC slots after downtime", () => {
    const mondayBeforeRun = new Date("2026-08-03T01:15:00.000Z");
    expect(
      scheduledSlot(
        { enabled: true, frequency: "daily", hour: 2, retention: 7 },
        mondayBeforeRun,
      ),
    ).toBe("2026-08-02");
    expect(
      scheduledSlot(
        {
          enabled: true,
          frequency: "weekly",
          hour: 2,
          weekday: 1,
          retention: 7,
        },
        mondayBeforeRun,
      ),
    ).toBe("2026-07-27-w1");
  });

  it("preserves all websites when schedule changes overlap", async () => {
    await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        saveBackupSchedule(`race-${index}.example`, {
          enabled: true,
          frequency: "daily",
          hour: 2,
          retention: 5,
        }),
      ),
    );
    const value = JSON.parse(
      await readFile(join(directory, "backup-schedules.json"), "utf8"),
    );
    expect(Object.keys(value.sites)).toHaveLength(24);
  });

  it("allows only one concurrent scheduler claim", async () => {
    for (const domain of ["one.example", "two.example"])
      await saveBackupSchedule(domain, {
        enabled: true,
        frequency: "daily",
        hour: 2,
        retention: 5,
      });
    const claims = await Promise.all(
      Array.from({ length: 4 }, () =>
        claimDueBackupSchedules(new Date("2026-08-03T02:15:00.000Z")),
      ),
    );
    expect(claims.flat()).toHaveLength(1);
  });

  it("claims one due site at a time and finalizes only after success", async () => {
    for (const domain of ["one.example.com", "two.example.com"])
      await saveBackupSchedule(domain, {
        enabled: true,
        frequency: "daily",
        hour: 2,
        retention: 5,
      });

    const now = new Date("2026-08-03T02:15:00.000Z");
    const [first] = await claimDueBackupSchedules(now);
    expect(first.domain).toBe("one.example.com");
    expect(await getBackupSchedule("one.example.com")).not.toHaveProperty(
      "leaseToken",
    );
    expect(
      (await getBackupSchedule("two.example.com")).pendingSlot,
    ).toBeUndefined();
    expect(await claimDueBackupSchedules(now)).toHaveLength(0);

    await completeBackupSchedule(
      first.domain,
      first.slot,
      first.leaseToken,
      "backup-1",
    );
    expect((await claimDueBackupSchedules(now))[0].domain).toBe(
      "two.example.com",
    );
    expect(await getBackupSchedule("one.example.com")).toMatchObject({
      lastScheduledFor: "2026-08-03",
      lastOutcome: "success",
      lastBackupId: "backup-1",
    });
  });

  it("reclaims an unfinished slot after its restart-safe lease expires", async () => {
    await saveBackupSchedule("example.com", {
      enabled: true,
      frequency: "daily",
      hour: 2,
      retention: 5,
    });
    const started = new Date("2026-08-03T02:15:00.000Z");
    const [first] = await claimDueBackupSchedules(started);
    expect(
      await claimDueBackupSchedules(new Date("2026-08-03T02:49:59.000Z")),
    ).toHaveLength(0);

    const [reclaimed] = await claimDueBackupSchedules(
      new Date("2026-08-03T02:50:00.000Z"),
    );
    expect(reclaimed).toMatchObject({ slot: first.slot });
    expect(reclaimed.leaseToken).not.toBe(first.leaseToken);
    expect(reclaimed.schedule.attempts).toBe(2);
    expect(
      await completeBackupSchedule(
        first.domain,
        first.slot,
        first.leaseToken,
        "stale",
      ),
    ).toBe(false);
    expect(
      await completeBackupSchedule(
        reclaimed.domain,
        reclaimed.slot,
        reclaimed.leaseToken,
        "current",
      ),
    ).toBe(true);
  });

  it("retries failures three times and leaves a visible terminal failure", async () => {
    await saveBackupSchedule("example.com", {
      enabled: true,
      frequency: "daily",
      hour: 2,
      retention: 5,
    });
    let attemptAt = new Date("2026-08-03T02:15:00.000Z");

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const [claim] = await claimDueBackupSchedules(attemptAt);
      expect(claim.schedule.attempts).toBe(attempt);
      const outcome = await retryBackupSchedule(
        claim.domain,
        claim.slot,
        claim.leaseToken,
        "Site operation is busy.",
        attemptAt,
      );
      expect(outcome.terminal).toBe(attempt === 3);
      if (attempt < 3) {
        expect(
          await claimDueBackupSchedules(
            new Date(attemptAt.getTime() + 5 * 60_000 - 1),
          ),
        ).toHaveLength(0);
        attemptAt = new Date(attemptAt.getTime() + 5 * 60_000);
      }
    }

    expect(await getBackupSchedule("example.com")).toMatchObject({
      lastScheduledFor: "2026-08-03",
      lastOutcome: "failed",
      lastMessage: expect.stringContaining("failed after 3 attempts"),
    });
    expect(await claimDueBackupSchedules(attemptAt)).toHaveLength(0);
    expect(
      JSON.parse(
        await readFile(join(directory, "backup-schedules.json"), "utf8"),
      ),
    ).toMatchObject({ sites: { "example.com": { retention: 5 } } });
  });
});
