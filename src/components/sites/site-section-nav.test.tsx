// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiteSectionNav } from "./site-section-nav";

let pathname = "/sites/example.test/settings";

vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.ComponentProps<"a">) => (
    <a href={String(href)} {...props}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  pathname = "/sites/example.test/settings";
});

const linkText = (nav: HTMLElement) =>
  within(nav)
    .getAllByRole("link")
    .map((link) => link.textContent);

describe("site section navigation", () => {
  it("shows seven groups and the sections of the active one", () => {
    pathname = "/sites/example.test/git";
    render(<SiteSectionNav domain="example.test" />);

    const groups = screen.getByRole("navigation", {
      name: "example.test tools",
    });
    expect(linkText(groups)).toEqual([
      "Overview",
      "Deploy",
      "Files",
      "Data",
      "Domains",
      "Access",
      "Advanced",
    ]);
    const deploy = within(groups).getByRole("link", { name: "Deploy" });
    expect(deploy).toHaveAttribute("aria-current", "true");
    expect(deploy).toHaveAttribute("href", "/sites/example.test/actions");

    const sections = screen.getByRole("navigation", {
      name: "Deploy sections",
    });
    expect(linkText(sections)).toEqual([
      "Operations",
      "Git",
      "Environment",
      "Logs",
    ]);
    expect(within(sections).getByRole("link", { name: "Git" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("opens on the Overview, with Settings beside it", () => {
    render(<SiteSectionNav domain="example.test" />);
    const groups = screen.getByRole("navigation", {
      name: "example.test tools",
    });
    const overview = within(groups).getByRole("link", { name: "Overview" });
    expect(overview).toHaveAttribute("href", "/sites/example.test/overview");
    expect(overview).toHaveAttribute("aria-current", "true");
    const sections = screen.getByRole("navigation", {
      name: "Overview sections",
    });
    expect(linkText(sections)).toEqual(["Overview", "Settings"]);
    expect(
      within(sections).getByRole("link", { name: "Settings" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("names a tab after its only page and drops the second row", () => {
    pathname = "/servers/node-a/sites/example.test/settings";
    render(
      <SiteSectionNav
        domain="example.test"
        routeBase="/servers/node-a/sites"
        overview={false}
      />,
    );
    const settings = screen.getByRole("link", { name: "Settings" });
    expect(settings).toHaveAttribute("aria-current", "page");
    expect(settings).toHaveAttribute(
      "href",
      "/servers/node-a/sites/example.test/settings",
    );
    expect(screen.queryByRole("link", { name: "Overview" })).toBeNull();
    expect(
      screen.queryByRole("navigation", { name: /sections$/ }),
    ).not.toBeInTheDocument();
  });

  it("links connected-server sections under their route base", () => {
    pathname = "/servers/node-a/sites/example.test/cron-jobs";
    render(
      <SiteSectionNav
        domain="example.test"
        routeBase="/servers/node-a/sites"
      />,
    );
    expect(screen.getByRole("link", { name: "Advanced" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(screen.getByRole("link", { name: "Cron jobs" })).toHaveAttribute(
      "href",
      "/servers/node-a/sites/example.test/cron-jobs",
    );
  });

  it("keeps project endpoints limited to their supported sections", () => {
    pathname = "/sites/service.example.test/users";
    render(<SiteSectionNav domain="service.example.test" serviceSite />);
    const groups = screen.getByRole("navigation", {
      name: "service.example.test tools",
    });
    expect(linkText(groups)).toEqual(["Overview", "Domains", "Access"]);
    expect(screen.getByRole("link", { name: "SSH/FTP" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });
});
