import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({
  sites: [] as Record<string, unknown>[],
  schedules: vi.fn(),
  jobs: new Map<string, Record<string, unknown>>(),
}));
vi.mock("@/server/sites/site-service", async (original) => ({
  ...(await original<object>()),
  listManagedSites: async () => mocks.sites,
}));
vi.mock("@/server/backups/schedule", async (original) => ({
  ...(await original<object>()),
  getAllBackupSchedules: mocks.schedules,
}));
vi.mock("@/server/jobs/background-jobs", async (original) => ({
  ...(await original<object>()),
  latestSiteJobs: async () => mocks.jobs,
}));
vi.mock("@/server/monitoring/uptime-history", async (original) => ({
  ...(await original<object>()),
  getUptimeStats: async () => ({ day: 99.5, hours: [] }),
}));
vi.mock("@/server/monitoring/store", async (original) => ({
  ...(await original<object>()),
  getMonitoringSettings: async () => ({ sslDays: 14 }),
}));

import {
  getHealthSummary,
  getSiteOverview,
  listSitesWithHealth,
} from "./site-health";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const days = (count: number) =>
  new Date(NOW + count * 86_400_000).toISOString();
const actor = (canCreateSites: boolean) =>
  ({
    user: { id: "1", username: "a", canCreateSites, panelRole: "user" },
  }) as PanelActor;

beforeEach(() => {
  mocks.sites = [];
  mocks.jobs = new Map();
  mocks.schedules.mockReset().mockResolvedValue({});
});

describe("website health summary", () => {
  it("reports down websites and certificates by urgency", async () => {
    mocks.sites = [
      {
        id: 1,
        domain: "one.example.test",
        meta: { aliases: ["shop.example.com"] },
        uptime: {
          status: "down",
          lastCheckAt: days(-0.01),
          statusCode: 502,
          sslExpiresAt: days(40),
        },
      },
      {
        id: 2,
        domain: "two.example.test",
        uptime: {
          status: "up",
          lastCheckAt: days(-0.01),
          sslExpiresAt: days(5.5),
        },
      },
      {
        id: 3,
        domain: "three.example.test",
        uptime: {
          status: "up",
          lastCheckAt: days(-0.01),
          sslExpiresAt: days(-1),
        },
      },
      { id: 4, domain: "four.example.test" },
    ];
    const summary = await getHealthSummary(actor(false), NOW);
    expect(summary).toMatchObject({ sites: 4, monitored: 3, down: 1 });
    expect(
      summary.issues.map(({ site, severity, title, section, detail }) => [
        site,
        severity,
        title,
        section,
        detail,
      ]),
    ).toEqual([
      [
        "shop.example.com",
        "critical",
        "Website is down",
        "settings",
        "HTTP 502",
      ],
      [
        "three.example.test",
        "critical",
        "TLS certificate has expired",
        "certificates",
        undefined,
      ],
      [
        "two.example.test",
        "warning",
        "TLS certificate expires in 5 days",
        "certificates",
        undefined,
      ],
    ]);
  });

  it("warns about certificates on every website, using the earlier expiry", async () => {
    mocks.sites = [
      {
        id: 5,
        domain: "plain.example.test",
        certificate: { type: "lets-encrypt", expiresAt: days(3.2) },
      },
      {
        id: 6,
        domain: "probed.example.test",
        certificate: { type: "imported", expiresAt: days(10.5) },
        uptime: {
          status: "up",
          lastCheckAt: days(-0.01),
          sslExpiresAt: days(60),
        },
      },
      {
        id: 7,
        domain: "fine.example.test",
        certificate: { type: "self-signed", expiresAt: days(3650) },
      },
      { id: 8, domain: "none.example.test", certificate: null },
    ];
    const summary = await getHealthSummary(actor(false), NOW);
    expect(summary).toMatchObject({ sites: 4, monitored: 1, down: 0 });
    expect(summary.issues.map(({ domain, title }) => [domain, title])).toEqual([
      ["probed.example.test", "TLS certificate expires in 10 days"],
      ["plain.example.test", "TLS certificate expires in 3 days"],
    ]);
  });

  it("reports only a failed latest deployment, with its error for writers", async () => {
    mocks.sites = [
      { id: 7, domain: "App.example.test" },
      { id: 8, domain: "ok.example.test" },
    ];
    mocks.jobs.set("7:app.example.test", {
      status: "failed",
      error: "Build exited with code 1",
      createdAt: days(-1),
    });
    mocks.jobs.set("8:ok.example.test", {
      status: "succeeded",
      createdAt: days(-1),
    });

    const writer = await getHealthSummary(actor(true), NOW);
    expect(writer.issues).toEqual([
      expect.objectContaining({
        domain: "App.example.test",
        title: "Last deployment failed",
        detail: "Build exited with code 1",
        section: "actions",
      }),
    ]);
    const reader = await getHealthSummary(actor(false), NOW);
    expect(reader.issues[0].detail).toBeUndefined();
  });

  it("shows failed scheduled backups to writers only", async () => {
    mocks.sites = [{ id: 1, domain: "one.example.test" }];
    mocks.schedules.mockResolvedValue({
      "one.example.test": {
        enabled: true,
        lastOutcome: "failed",
        lastMessage: "Disk full",
        lastRunAt: days(-0.5),
      },
    });
    expect((await getHealthSummary(actor(true), NOW)).issues).toEqual([
      expect.objectContaining({
        title: "Scheduled backup failed",
        detail: "Disk full",
        section: "backups",
      }),
    ]);
    mocks.schedules.mockClear();
    expect((await getHealthSummary(actor(false), NOW)).issues).toEqual([]);
    expect(mocks.schedules).not.toHaveBeenCalled();
  });
});

describe("website overview", () => {
  beforeEach(() => {
    mocks.sites = [
      {
        id: 3,
        domain: "Shop.example.test",
        certificate: { type: "lets-encrypt", expiresAt: days(9.5) },
        uptime: {
          status: "up",
          lastCheckAt: days(-0.01),
          sslExpiresAt: days(80),
        },
      },
      {
        id: 4,
        domain: "other.example.test",
        uptime: { status: "down", lastCheckAt: days(-0.01) },
      },
    ];
    mocks.jobs.set("3:shop.example.test", {
      kind: "Deploy latest changes",
      status: "failed",
      error: "npm ci exited with code 1",
      createdAt: days(-1),
    });
    mocks.schedules.mockResolvedValue({
      "shop.example.test": {
        enabled: true,
        frequency: "daily",
        hour: 2,
        retention: 7,
        lastRunAt: days(-0.5),
        lastOutcome: "success",
        leaseToken: "secret-lease",
      },
    });
  });

  it("covers one website, with errors and backups for writers", async () => {
    const overview = await getSiteOverview(
      actor(true),
      "shop.EXAMPLE.test",
      NOW,
    );
    expect(overview.site.domain).toBe("Shop.example.test");
    expect(overview.issues.map((issue) => issue.title)).toEqual([
      "Last deployment failed",
      "TLS certificate expires in 9 days",
    ]);
    expect(overview.certificateExpiresAt).toBe(days(9.5));
    expect(overview.uptimeStats).toEqual({ day: 99.5, hours: [] });
    expect(overview.deployment?.error).toBe("npm ci exited with code 1");
    expect(overview.backups).toEqual({
      enabled: true,
      frequency: "daily",
      hour: 2,
      weekday: undefined,
      lastRunAt: days(-0.5),
      lastOutcome: "success",
      lastMessage: undefined,
    });
  });

  it("leaves out failure messages and backups for read-only users", async () => {
    const overview = await getSiteOverview(
      actor(false),
      "shop.example.test",
      NOW,
    );
    expect(overview.deployment).toMatchObject({ status: "failed" });
    expect(overview.deployment?.error).toBeUndefined();
    expect(overview.backups).toBeUndefined();
    expect(mocks.schedules).not.toHaveBeenCalled();
  });

  it("rejects a website the user cannot open", async () => {
    await expect(
      getSiteOverview(actor(true), "missing.example.test", NOW),
    ).rejects.toMatchObject({ code: "SITE_NOT_FOUND" });
  });
});

describe("website list health", () => {
  it("adds each website's problems, most urgent first, as badges", async () => {
    mocks.sites = [
      {
        id: 1,
        domain: "one.example.test",
        certificate: { type: "imported", expiresAt: days(2.5) },
        uptime: { status: "down", lastCheckAt: days(-0.01), statusCode: 503 },
      },
      { id: 2, domain: "two.example.test" },
    ];
    const sites = await listSitesWithHealth(actor(false), NOW);
    expect(sites.map((site) => [site.domain, site.issues])).toEqual([
      [
        "one.example.test",
        [
          {
            severity: "critical",
            title: "Website is down",
            section: "settings",
          },
          {
            severity: "warning",
            title: "TLS certificate expires in 2 days",
            section: "certificates",
          },
        ],
      ],
      ["two.example.test", []],
    ]);
  });
});
