// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DashboardView } from "./dashboard-view";

const NOW = Date.parse("2026-12-11T12:00:00Z");
afterEach(cleanup);

describe("dashboard", () => {
  it("links each problem to the section that fixes it", () => {
    render(
      <DashboardView
        now={NOW}
        canCreateSites
        summary={{
          sites: 3,
          monitored: 1,
          down: 1,
          issues: [
            {
              domain: "one.example.test",
              site: "shop.example.com",
              severity: "critical",
              title: "Website is down",
              detail: "HTTP 502",
              at: "2026-12-11T11:55:00Z",
              section: "settings",
            },
            {
              domain: "two.example.test",
              site: "two.example.test",
              severity: "warning",
              title: "TLS certificate expires in 5 days",
              at: "2026-12-16T12:00:00Z",
              section: "certificates",
            },
          ],
        }}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Dashboard",
    );
    expect(
      screen.getByRole("link", { name: "shop.example.com" }),
    ).toHaveAttribute("href", "/sites/one.example.test/settings");
    expect(screen.getByText(/5 min ago/)).toBeInTheDocument();
    expect(screen.getByText("HTTP 502")).toBeInTheDocument();
    // The expiry date is already in the title, so no "in 5 days" suffix.
    expect(screen.queryByText(/· in 5 days/)).not.toBeInTheDocument();
    expect(screen.getByText(/2 websites have no uptime check/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Add website" })).toHaveAttribute(
      "href",
      "/sites/new",
    );
    // Server usage is only for managers and Super Admins.
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });

  it("shows CPU steal under the CPU meter", () => {
    render(
      <DashboardView
        now={NOW}
        canCreateSites={false}
        summary={{ sites: 1, monitored: 1, down: 0, issues: [] }}
        server={{
          point: { t: NOW - 60_000, cpu: 40, mem: 20, disk: 30, steal: 12.5 },
          limits: { cpu: 90, memory: 90, disk: 75, steal: 10 },
        }}
      />,
    );
    expect(screen.getByText("CPU steal 12.5% (alert at 10%)")).toBeVisible();
  });

  it("shows an all-clear state and server usage against its limits", () => {
    render(
      <DashboardView
        now={NOW}
        canCreateSites={false}
        summary={{ sites: 2, monitored: 2, down: 0, issues: [] }}
        server={{
          point: { t: NOW - 60_000, cpu: 12.4, mem: 91.2, disk: 40 },
          limits: { cpu: 90, memory: 90, disk: 75, steal: 10 },
        }}
      />,
    );
    expect(screen.getByText("Nothing needs attention")).toBeVisible();
    expect(screen.getByRole("meter", { name: "Memory usage" })).toHaveAttribute(
      "aria-valuenow",
      "91",
    );
    expect(screen.getByText("Sampled 1 min ago")).toBeVisible();
    // Points sampled before steal was recorded show no steal line.
    expect(screen.queryByText(/CPU steal/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Add website" })).toBeNull();
  });

  it("says so when website health could not be loaded", () => {
    render(<DashboardView now={NOW} canCreateSites summary={null} />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "could not be loaded from CloudPanel",
    );
  });

  it("counts down to the server expiry date and alerts in the last 14 days", () => {
    const view = (expiresOn: string) =>
      render(
        <DashboardView
          now={NOW}
          canCreateSites={false}
          summary={{ sites: 0, monitored: 0, down: 0, issues: [] }}
          server={{
            limits: { cpu: 90, memory: 90, disk: 75, steal: 10 },
            expiresOn,
            canEditExpiry: true,
          }}
        />,
      );
    view("2027-03-11");
    expect(screen.getByText("90 days left")).toBeVisible();
    expect(screen.getByText("Active")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    view("2027-01-20");
    expect(screen.getByText("Renew soon")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "This server expires in 40 days.",
    );
    cleanup();
    view("2026-12-20");
    expect(screen.getByText("Renew now")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This server expires in 9 days.",
    );
    cleanup();
    view("");
    expect(screen.getByRole("link", { name: "Set date" })).toHaveAttribute(
      "href",
      "/settings#server-identity",
    );
  });

  it("puts expiry above the attention list and shows server details", () => {
    render(
      <DashboardView
        now={NOW}
        canCreateSites={false}
        summary={{ sites: 0, monitored: 0, down: 0, issues: [] }}
        server={{
          limits: { cpu: 90, memory: 90, disk: 75, steal: 10 },
          expiresOn: "2027-03-11",
          details: {
            ipv4Addresses: ["203.0.113.10"],
            ipv6Addresses: [],
            os: "Ubuntu 24.04.1 LTS",
            memoryTotalBytes: 8 * 1024 ** 3,
            diskTotalBytes: 100 * 1024 ** 3,
            uptimeSeconds: 3600,
          },
        }}
      />,
    );
    const expiry = screen.getByText("Server expiry");
    const attention = screen.getByText("Needs attention");
    expect(
      expiry.compareDocumentPosition(attention) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByText("203.0.113.10")[0]).toBeVisible();
    expect(screen.getAllByText("Ubuntu 24.04.1 LTS")[0]).toBeVisible();
    expect(screen.getAllByText("Not available")[0]).toBeVisible();
    expect(screen.queryByText("Processor")).toBeNull();
    expect(screen.queryByText("Kernel")).toBeNull();
    expect(screen.queryByText("Hostname")).toBeNull();
    expect(screen.getByRole("link", { name: "More" })).toHaveAttribute(
      "href",
      "/information",
    );
  });
});
