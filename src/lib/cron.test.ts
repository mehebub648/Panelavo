import { describe, expect, it } from "vitest";
import {
  cronScheduleError,
  describeSchedule,
  hasUnescapedPercent,
} from "./cron";

describe("describeSchedule", () => {
  it.each([
    ["* * * * *", "Every minute"],
    ["*/5 * * * *", "Every 5 minutes"],
    ["0 * * * *", "Every hour"],
    ["15 * * * *", "Every hour at minute 15"],
    ["0 */6 * * *", "Every 6 hours at minute 0"],
    ["30 3 * * *", "Daily at 03:30"],
    ["0 0 * * 0", "Every Sunday at 00:00"],
    ["0 9 * * 7", "Every Sunday at 09:00"],
    ["0 9 * * mon", "Every Monday at 09:00"],
    ["0 8 * * 1-5", "Weekdays at 08:00"],
    ["0 2 1 * *", "Monthly on day 1 at 02:00"],
  ])("describes %s", (schedule, description) => {
    expect(describeSchedule(schedule)).toBe(description);
  });

  it.each(["0 0 1 1 *", "1,31 * * * *", "0 3 1 * 1", "0 25 * * *", "* *"])(
    "leaves %s as written",
    (schedule) => {
      expect(describeSchedule(schedule)).toBeNull();
    },
  );
});

describe("cronScheduleError", () => {
  it("accepts cron syntax and refuses anything else", () => {
    expect(cronScheduleError(" */5  1-5 * jan mon-fri ")).toBeNull();
    expect(cronScheduleError("")).toMatch(/five fields/);
    expect(cronScheduleError("* * * *")).toMatch(/five fields/);
    expect(cronScheduleError("* * * * ;reboot")).toMatch(/Use only/);
  });
});

describe("hasUnescapedPercent", () => {
  it("finds a % that cron would treat as input", () => {
    expect(hasUnescapedPercent("date +%F")).toBe(true);
    expect(hasUnescapedPercent("%")).toBe(true);
    expect(hasUnescapedPercent("date +\\%F")).toBe(false);
    expect(hasUnescapedPercent("php artisan schedule:run")).toBe(false);
  });
});
