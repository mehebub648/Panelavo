import { describe, expect, it } from "vitest";
import {
  describeServerExpiry,
  isExpiryDate,
  serverExpiry,
} from "./server-expiry";

const NOW = Date.parse("2026-12-13T18:30:00Z");

describe("server expiry countdown", () => {
  it("counts whole UTC days and warns at 60, alerts at 14", () => {
    expect(serverExpiry("2027-03-13", NOW)).toMatchObject({
      days: 90,
      level: "ok",
    });
    expect(serverExpiry("2027-02-11", NOW)).toMatchObject({
      days: 60,
      level: "warning",
    });
    expect(serverExpiry("2026-12-27", NOW)).toMatchObject({
      days: 14,
      level: "critical",
    });
    expect(serverExpiry("2026-12-13", NOW)).toMatchObject({
      days: 0,
      level: "critical",
    });
    expect(serverExpiry("2026-12-10", NOW)).toMatchObject({
      days: -3,
      level: "expired",
    });
  });

  it("ignores missing or impossible dates", () => {
    expect(serverExpiry("", NOW)).toBeNull();
    expect(serverExpiry("2027-02-30", NOW)).toBeNull();
    expect(isExpiryDate("2028-02-29")).toBe(true);
  });

  it("describes the countdown", () => {
    expect(describeServerExpiry(serverExpiry("2026-12-14", NOW)!)).toBe(
      "1 day left",
    );
    expect(describeServerExpiry(serverExpiry("2026-12-13", NOW)!)).toBe(
      "Expires today",
    );
    expect(describeServerExpiry(serverExpiry("2026-12-12", NOW)!)).toBe(
      "Expired 1 day ago",
    );
  });
});
