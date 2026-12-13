// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SiteOverview as Overview } from "@/server/health/site-health";
import { SiteOverview } from "./site-overview";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const days = (count: number) =>
  new Date(NOW + count * 86_400_000).toISOString();
afterEach(cleanup);

const overview = (changes: Partial<Overview> = {}): Overview => ({
  site: {
    id: "3",
    domain: "26003.mehebub.com",
    type: "nodejs",
    runtimeVersion: "22",
    siteUser: "shop",
    appPort: 3000,
    rootDirectory: "26003.mehebub.com",
    createdAt: "2026-03-02T10:00:00Z",
    url: "https://26003.mehebub.com",
    certificate: { type: "lets-encrypt", expiresAt: days(5.5) },
    meta: { aliases: ["shop.example.com"] },
    uptime: {
      status: "down",
      lastCheckAt: days(-0.004),
      statusCode: 502,
      failures: 2,
      alerted: true,
    },
    label: "",
    category: "uncategorized",
    categoryLabel: "Uncategorized",
    categoryOrder: 0,
  },
  issues: [
    {
      domain: "26003.mehebub.com",
      site: "shop.example.com",
      severity: "critical",
      title: "Website is down",
      detail: "HTTP 502",
      at: days(-0.004),
      section: "settings",
    },
  ],
  certificateExpiresAt: days(5.5),
  uptimeStats: {
    day: 99.3,
    month: 99.95,
    responseMs: 240,
    hours: [...Array(22).fill(1), 0.5, 0],
  },
  deployment: {
    kind: "Deploy latest changes",
    status: "failed",
    createdAt: days(-1),
    finishedAt: days(-0.99),
    error: "npm ci exited with code 1",
  },
  backups: {
    enabled: true,
    frequency: "weekly",
    hour: 3,
    weekday: 0,
    lastRunAt: days(-2),
    lastOutcome: "success",
  },
  sslDays: 14,
  ...changes,
});

const tile = (title: string) =>
  screen
    .getByRole("heading", { name: title })
    .closest<HTMLElement>("div.rounded-2xl")!;

describe("website overview", () => {
  it("shows state, problems and where to fix them", () => {
    render(
      <SiteOverview
        overview={overview()}
        applicationRoot="26003.mehebub.com/app"
        canWrite
        now={NOW}
      />,
    );
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
      "Overview",
    );
    expect(screen.getByRole("link", { name: "Open Settings" })).toHaveAttribute(
      "href",
      "/sites/26003.mehebub.com/settings",
    );
    expect(within(tile("Uptime")).getByText("Down")).toBeVisible();
    expect(
      within(tile("Uptime")).getByText(
        "99.3% in 24 h · 99.95% in 30 days · 240 ms average",
      ),
    ).toBeVisible();
    expect(
      within(tile("Uptime")).getByRole("img", {
        name: "Last 24 hours: 24 checked, 2 with failed checks",
      }),
    ).toBeVisible();
    expect(within(tile("Certificate")).getByText("Expires soon")).toBeVisible();
    expect(
      within(tile("Certificate")).getByText("Let's Encrypt"),
    ).toBeVisible();
    expect(
      within(tile("Certificate")).getByText("Expires in 5 days (Dec 17, 2026)"),
    ).toBeVisible();
    expect(within(tile("Deployment")).getByText("Failed")).toBeVisible();
    expect(screen.getByText("npm ci exited with code 1")).toBeVisible();
    expect(
      within(tile("Scheduled backups")).getByText(
        "Weekly on Sunday at 03:00 UTC · last run 2 days ago",
      ),
    ).toBeVisible();
    expect(screen.getByText("Node.js 22")).toBeVisible();
    expect(screen.getByText("26003.mehebub.com/app")).toBeVisible();
    expect(screen.getByText("shop.example.com")).toBeVisible();
  });

  it("hides backups and failure messages from read-only users", () => {
    render(
      <SiteOverview
        overview={overview({ issues: [], backups: undefined })}
        canWrite={false}
        now={NOW}
      />,
    );
    expect(screen.queryByText("Needs attention")).toBeNull();
    expect(screen.queryByText("Scheduled backups")).toBeNull();
    expect(screen.queryByText("npm ci exited with code 1")).toBeNull();
  });

  it("points project endpoints to their parent website", () => {
    const base = overview();
    render(
      <SiteOverview
        overview={{
          ...base,
          issues: [],
          deployment: undefined,
          site: {
            ...base.site,
            certificate: null,
            uptime: undefined,
            meta: { parent: "26003.mehebub.com", serviceName: "api" },
          },
          certificateExpiresAt: undefined,
        }}
        canWrite
        now={NOW}
      />,
    );
    expect(screen.queryByText("Deployment")).toBeNull();
    expect(screen.queryByText("Scheduled backups")).toBeNull();
    expect(screen.getByText("Not checked")).toBeVisible();
    expect(screen.getByText("No certificate is installed.")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "26003.mehebub.com" }),
    ).toHaveAttribute("href", "/sites/26003.mehebub.com/overview");
  });
  it("says a deployment is not needed for websites served from their files", () => {
    const base = overview();
    render(
      <SiteOverview
        overview={{
          ...base,
          issues: [],
          deployment: undefined,
          site: { ...base.site, type: "php" },
        }}
        canWrite
        now={NOW}
      />,
    );
    const deployment = tile("Deployment");
    expect(within(deployment).getByText("Not needed")).toBeVisible();
    expect(
      within(deployment).getByText(/changes are live once saved/),
    ).toBeVisible();
  });
});
