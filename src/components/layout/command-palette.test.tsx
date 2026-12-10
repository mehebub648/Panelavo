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
import { CommandPalette } from "./command-palette";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/sites",
}));

const sitesResponse = (sites: Array<{ domain: string }>) => ({
  status: 200,
  json: async () => ({ success: true, data: { sites } }),
});

beforeEach(() => {
  push.mockClear();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        sitesResponse([
          { domain: "shop.example.com" },
          { domain: "blog.example.com" },
        ]),
      ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPalette(currentDomain?: string) {
  const onClose = vi.fn();
  const signOut = vi.fn();
  render(
    <CommandPalette
      open
      onClose={onClose}
      pages={[
        { label: "Dashboard", href: "/dashboard" },
        { label: "Resources", href: "/resources", group: "Server" },
      ]}
      actions={[{ label: "Sign out", run: signOut }]}
      currentDomain={currentDomain}
    />,
  );
  return {
    onClose,
    signOut,
    input: screen.getByRole("combobox", { name: "Search pages and websites" }),
  };
}

describe("CommandPalette", () => {
  it("searches websites and opens the chosen one with Enter", async () => {
    const { onClose, input } = renderPalette();
    expect(input).toHaveFocus();
    await screen.findByRole("option", { name: /shop\.example\.com/ });
    fireEvent.change(input, { target: { value: "blog" } });
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["blog.example.com"]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(push).toHaveBeenCalledWith("/sites/blog.example.com/overview");
    expect(onClose).toHaveBeenCalled();
  });

  it("moves through results with the arrow keys and runs actions", async () => {
    const { signOut, input } = renderPalette();
    await screen.findByRole("option", { name: /shop/ });
    // Dashboard, Resources, blog, shop, Sign out: Up from the first wraps around.
    fireEvent.keyDown(input, { key: "ArrowUp" });
    const signOutOption = screen.getByRole("option", { name: "Sign out" });
    expect(signOutOption).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", signOutOption.id);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(signOut).toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("opens a section of the website being viewed", async () => {
    const { input } = renderPalette("shop.example.com");
    await screen.findByRole("option", { name: /shop/ });
    fireEvent.change(input, { target: { value: "backups" } });
    const sections = screen.getByRole("group", { name: "Website sections" });
    fireEvent.click(within(sections).getByRole("option", { name: /Backups/ }));
    expect(push).toHaveBeenCalledWith("/sites/shop.example.com/backups");
  });

  it("says when nothing matches or websites could not be loaded", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 500,
      json: async () => ({
        success: false,
        error: { message: "Unavailable." },
      }),
    } as Response);
    const { input } = renderPalette();
    expect(
      await screen.findByText("Websites could not be loaded."),
    ).toBeVisible();
    expect(screen.getByRole("option", { name: "Dashboard" })).toBeVisible();
    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.getByText("Nothing matches “zzz”.")).toBeVisible();
  });
});
