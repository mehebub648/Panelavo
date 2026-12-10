// @vitest-environment jsdom

import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPanelUser, PanelRole } from "@/types/cloudpanel";
import { AppShell } from "./app-shell";

const navigation = vi.hoisted(() => ({
  pathname: "/sites",
  tab: "",
  push: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams({ tab: navigation.tab }),
  useRouter: () => ({
    push: navigation.push,
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));
vi.mock("@/components/brand", () => ({ Brand: () => <span>Panelavo</span> }));
beforeEach(() => {
  navigation.pathname = "/sites";
  navigation.tab = "";
  navigation.push.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          outgoing: [
            { id: "node-a", label: "Second server", fullAccess: true },
          ],
        },
      }),
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const current = () =>
  within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByText(
    (_, element) => element?.getAttribute("aria-current") === "page",
  );
const trailText = () =>
  within(screen.getByRole("navigation", { name: "Breadcrumb" }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

function user(panelRole: PanelRole): CloudPanelUser {
  return {
    id: panelRole,
    username: panelRole,
    panelRole,
    canCreateSites: panelRole !== "user",
  };
}

describe("Fleet navigation visibility", () => {
  it("renders the complete local navigation for a Super Admin", () => {
    render(
      <AppShell user={user("super-admin")}>
        <p>Node content</p>
      </AppShell>,
    );
    expect(screen.getByRole("link", { name: "AI access" })).toBeVisible();
    // Every page is one click away; groups replace the old collapsed menu.
    expect(screen.getByText("Server")).toBeVisible();
    expect(screen.getByText("Administration")).toBeVisible();
    expect(screen.getByRole("link", { name: "VPN" })).toBeVisible();
    for (const label of [
      "Websites",
      "Cloudflare DNS",
      "AI access",
      "Resources",
      "Information",
      "VPN",
      "About",
      "Users",
      "Audit",
      "Settings",
    ])
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings",
    );
    expect(screen.getByRole("link", { name: "Websites" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Open account menu" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Cloudflare DNS" }),
    ).toHaveAttribute("href", "/domains");
    expect(
      screen.getByRole("button", { name: "Switch server" }),
    ).toHaveAttribute("aria-haspopup", "menu");
  });
  it.each(["manager", "admin", "user"] as const)(
    "offers account switching without disclosing Fleet to %s",
    (role) => {
      render(
        <AppShell user={user(role)}>
          <p>Content</p>
        </AppShell>,
      );
      expect(
        screen.queryByRole("link", { name: "Fleet" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Switch server" }),
      ).toHaveAttribute("aria-haspopup", "menu");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("replaces the sidebar profile with switching, without a Fleet page", async () => {
    render(
      <AppShell user={user("super-admin")}>
        <p>Content</p>
      </AppShell>,
    );
    expect(
      screen.queryByRole("link", { name: "Fleet" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Switch server" }),
    ).toHaveAttribute("aria-haspopup", "menu");
    expect(
      screen.queryByRole("combobox", { name: "Switch server" }),
    ).not.toBeInTheDocument();
  });

  it("switches servers and points all server navigation at the selected Node", async () => {
    navigation.pathname = "/servers/node-a";
    navigation.tab = "resources";
    render(
      <AppShell user={user("super-admin")}>
        <p>Content</p>
      </AppShell>,
    );
    expect(
      screen.getByRole("button", { name: "Switch server" }),
    ).toHaveAttribute("aria-haspopup", "menu");
    expect(screen.getByRole("link", { name: "Websites" })).toHaveAttribute(
      "href",
      "/servers/node-a?tab=websites",
    );
    expect(screen.getByRole("link", { name: "Users" })).toHaveAttribute(
      "href",
      "/servers/node-a?tab=users",
    );
    for (const label of [
      "Websites",
      "Cloudflare DNS",
      "AI access",
      "Resources",
      "Information",
      "VPN",
      "About",
      "Users",
      "Audit",
      "Settings",
    ])
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/servers/node-a?tab=settings",
    );
    expect(
      screen.getByRole("link", { name: "Cloudflare DNS" }),
    ).toHaveAttribute("href", "/servers/node-a?tab=domains");
  });

  it("names Cloudflare DNS in the trail locally and on connected servers", () => {
    navigation.pathname = "/domains";
    const local = render(
      <AppShell user={user("super-admin")}>
        <p>DNS content</p>
      </AppShell>,
    );
    expect(current()).toHaveTextContent("Cloudflare DNS");
    local.unmount();

    navigation.pathname = "/servers/node-a";
    navigation.tab = "domains";
    render(
      <AppShell user={user("super-admin")}>
        <p>Remote DNS content</p>
      </AppShell>,
    );
    expect(current()).toHaveTextContent("Cloudflare DNS");
  });

  it.each([
    ["user", ["Websites", "Cloudflare DNS", "AI access", "About"], []],
    [
      "manager",
      ["Websites", "Resources", "Information", "About"],
      ["VPN", "Users", "Audit", "Settings"],
    ],
  ] as const)(
    "shows %s only the pages their role allows",
    (role, shown, hidden) => {
      render(
        <AppShell user={user(role)}>
          <p>Content</p>
        </AppShell>,
      );
      for (const label of shown)
        expect(screen.getByRole("link", { name: label })).toBeVisible();
      for (const label of hidden)
        expect(
          screen.queryByRole("link", { name: label }),
        ).not.toBeInTheDocument();
      expect(screen.queryByText("Administration")).not.toBeInTheDocument();
    },
  );

  it("leaves the page heading to the page and shows where it sits", () => {
    navigation.pathname = "/audit";
    const audit = render(
      <AppShell user={user("super-admin")}>
        <p>Audit content</p>
      </AppShell>,
    );
    // Pages render their own h1; the shell adds only the trail.
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
    expect(trailText()).toEqual(["Administration", "Audit"]);
    expect(current()).toHaveTextContent("Audit");
    audit.unmount();

    navigation.pathname = "/sites/shop.example.com/git";
    render(
      <AppShell user={user("user")}>
        <p>Workspace</p>
      </AppShell>,
    );
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(trail).getByRole("link", { name: "Websites" }),
    ).toHaveAttribute("href", "/sites");
    const sidebar = screen.getByRole("navigation", { name: "Main navigation" });
    expect(
      within(sidebar).getByRole("link", { name: "Websites" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("keeps local management independent of account server discovery", () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    render(
      <AppShell user={user("super-admin")}>
        <p>Local content</p>
      </AppShell>,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Websites" })).toHaveAttribute(
      "href",
      "/sites",
    );
    expect(screen.getByText("Local content")).toBeInTheDocument();
  });

  it("opens the command palette from the header and with Ctrl+K", () => {
    render(
      <AppShell user={user("user")}>
        <p>Content</p>
      </AppShell>,
    );
    const palette = () =>
      screen.queryByRole("dialog", { name: "Search the panel" });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(palette()).toBeVisible();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(palette()).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Search pages and websites" }),
    );
    expect(palette()).toBeVisible();
    expect(
      within(palette()!).getByRole("option", { name: "Dashboard" }),
    ).toBeVisible();
  });

  it("locks background scrolling while the responsive menu is open", () => {
    render(
      <AppShell user={user("user")}>
        <p>Content</p>
      </AppShell>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(screen.getByLabelText("Main menu")).toBeVisible();
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByLabelText("Main menu")).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");
  });
});
