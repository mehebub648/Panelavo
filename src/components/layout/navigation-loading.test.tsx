// @vitest-environment jsdom
/* eslint-disable @next/next/no-html-link-for-pages -- Raw anchors exercise the document navigation listener. */
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationLoading } from "./navigation-loading";
const route = vi.hoisted(() => ({
  pathname: "/sites/example.test",
  search: "tab=websites",
}));
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useSearchParams: () => new URLSearchParams(route.search),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
describe("navigation loading completion", () => {
  it("clears the overlay immediately when only the query changes", () => {
    vi.useFakeTimers();
    route.search = "tab=websites";
    window.history.replaceState({}, "", "/sites/example.test?tab=websites");
    const view = render(
      <>
        <NavigationLoading />
        <a href="/sites/example.test?tab=settings">Settings</a>
      </>,
    );
    fireEvent.click(screen.getByText("Settings"));
    // The overlay starts after the click has finished dispatching.
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(screen.queryByRole("status")).not.toBeNull();
    route.search = "tab=settings";
    view.rerender(
      <>
        <NavigationLoading />
        <a href="/sites/example.test?tab=settings">Settings</a>
      </>,
    );
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("does not block the page for history changes to an anchor on the same route", () => {
    route.search = "tab=settings";
    window.history.replaceState(
      {},
      "",
      "/sites/example.test?tab=settings#notifications",
    );
    render(<NavigationLoading />);
    fireEvent.popState(window);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
