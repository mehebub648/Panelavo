// @vitest-environment jsdom
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ status: vi.fn(), redirect: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("next/link", () => ({
  default: ({
    children,
    href,
  }: {
    children: React.ReactNode;
    href: string;
  }) => <a href={href}>{children}</a>,
}));
vi.mock("@/components/layout/app-shell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => (
    <main>{children}</main>
  ),
}));
vi.mock("@/components/settings/update-maintenance-guard", () => ({
  UpdateMaintenanceGuard: () => null,
}));
vi.mock("@/server/auth/require-user", () => ({
  requireUserOrRedirect: vi.fn(async () => ({ user: { id: "owner" } })),
}));
vi.mock("@/server/updates/panel-updater", () => ({
  isPanelUpdateRunning: vi.fn(async () => false),
}));
vi.mock("@/server/settings/store", () => ({
  getServerProfile: vi.fn(async () => ({ nickname: "Staging" })),
  serverDisplayIdentity: (profile: { nickname: string }) => profile,
}));
vi.mock("@/server/auth/panelavo-account-servers", () => ({
  refreshCloudServerIdentity: vi.fn(),
}));
vi.mock("@/server/network/system-status", () => ({
  getSystemStatus: mocks.status,
}));
import PanelLayout from "./layout";

describe("management availability during DNS failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redirect.mockImplementation((path) => {
      throw new Error(`redirect:${path}`);
    });
  });
  afterEach(cleanup);
  it("retains existing management while showing a DNS diagnostic", async () => {
    mocks.status.mockResolvedValue({
      baseDomain: "example.com",
      ready: false,
      reason: "DNS is not resolving.",
    });
    render(
      await PanelLayout({ children: <button>Manage existing website</button> }),
    );
    expect(
      screen.getByRole("button", { name: "Manage existing website" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain(
      "New website creation is paused",
    );
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
  it("retains initial setup when no installation address is configured", async () => {
    mocks.status.mockResolvedValue({ baseDomain: "", ready: false });
    await expect(PanelLayout({ children: null })).rejects.toThrow(
      "redirect:/setup",
    );
  });
  it("renders a healthy workspace without a warning", async () => {
    mocks.status.mockResolvedValue({ baseDomain: "example.com", ready: true });
    render(await PanelLayout({ children: <p>Workspace</p> }));
    expect(screen.queryByRole("status")).toBeNull();
  });
});
