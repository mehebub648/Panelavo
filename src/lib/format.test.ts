import { describe, expect, it } from "vitest";
import { formatBytes, formatUptime } from "./format";

describe("formatBytes", () => {
  it("uses binary units with one decimal above bytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 ** 3)).toBe("5.0 GB");
    expect(formatBytes(3 * 1024 ** 5)).toBe("3072.0 TB");
  });
  it("shows the caller's placeholder for empty values and never an undefined unit", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(0, "—")).toBe("—");
    expect(formatBytes(Number.NaN, "—")).toBe("—");
    expect(formatBytes(0.5)).toBe("1 B");
  });
});

describe("formatUptime", () => {
  it("picks the two most useful units", () => {
    expect(formatUptime(45)).toBe("45s");
    expect(formatUptime(12 * 60)).toBe("12m");
    expect(formatUptime(3 * 3600 + 5 * 60)).toBe("3h 5m");
    expect(formatUptime(2 * 86400 + 4 * 3600)).toBe("2d 4h");
  });
  it("shows a dash for missing or invalid values", () => {
    expect(formatUptime(0)).toBe("—");
    expect(formatUptime(-5)).toBe("—");
  });
});
