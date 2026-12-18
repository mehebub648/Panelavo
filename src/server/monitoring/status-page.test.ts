import { describe, expect, it } from "vitest";
import { formatDuration, renderStatusPage, type ServerStatus } from "./status-page";

const status: ServerStatus = {
  status: "online",
  checkedAt: "2026-12-18T12:00:00.000Z",
  serverUptimeSeconds: 3 * 86_400 + 4 * 3_600,
  panel: {
    upSince: Date.parse("2026-12-15T08:00:00Z"),
    recordedSince: Date.parse("2026-11-20T00:00:00Z"),
    percent: { day: 100, week: 99.5, month: null },
    outages: [{ from: Date.parse("2026-12-15T07:40:00Z"), to: Date.parse("2026-12-15T08:00:00Z") }],
  },
};

describe("status page", () => {
  it("shows the server's own uptime and the panel record, and escapes the host", () => {
    const html = renderStatusPage(status, "status.203.0.113.10.sslip.io");
    expect(html).toContain("<dd>status.203.0.113.10.sslip.io</dd>");
    expect(html).toContain("<dd>3d 4h</dd>");
    expect(html).toContain("<dd>100%</dd>");
    expect(html).toContain("<dd>99.50%</dd>");
    expect(html).toContain("2026-12-15 07:40 UTC for 20m");
    expect(renderStatusPage(status, "<b>x</b>")).not.toContain("<b>x</b>");
    expect(renderStatusPage(status, null)).toContain("<dd>this server</dd>");
  });

  it("formats durations compactly", () => {
    expect(formatDuration(59)).toBe("0m");
    expect(formatDuration(3_660)).toBe("1h 1m");
    expect(formatDuration(90_000)).toBe("1d 1h");
  });
});
