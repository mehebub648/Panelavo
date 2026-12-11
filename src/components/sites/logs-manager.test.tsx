// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogsManager, type LogsData } from "./logs-manager";

const listing: LogsData = {
  path: "/home/site/logs",
  items: [],
  files: [
    {
      name: "nginx/access.log",
      size: 2048,
      modified: 1_700_000_000,
      readable: true,
    },
    {
      name: "nginx/access.log-2026-12-01",
      size: 10,
      modified: 1_690_000_000,
      readable: true,
    },
    {
      name: ".pm2/app-out.log",
      size: 64,
      modified: 1_700_000_100,
      readable: true,
    },
  ],
};

type Call = { method: string; body?: Record<string, unknown> };
let calls: Call[] = [];
let respond: (call: Call) => unknown;

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const call = {
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      return new Response(
        JSON.stringify({ success: true, data: respond(call) }),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const chunk = (start: number, end: number, content: string, size = 5000) => ({
  name: "nginx/access.log",
  size,
  inode: 42,
  start,
  end,
  content,
  truncated: start > 0,
});

describe("website logs", () => {
  it("groups web server and PM2 logs and folds rotated copies away", () => {
    respond = () => listing;
    render(<LogsManager domain="site.test" initialData={listing} />);

    const web = screen.getByRole("region", { name: "Web server and PHP" });
    expect(within(web).getByText("nginx/access.log")).toBeVisible();
    expect(within(web).getByText("Older rotated logs (1)")).toBeVisible();
    const pm2 = screen.getByRole("region", { name: "Application (PM2)" });
    expect(within(pm2).getByText("app-out.log")).toBeVisible();
  });

  it("opens the newest part, searches it and loads older entries", async () => {
    respond = (call) =>
      call.body?.offset === undefined
        ? chunk(4000, 5000, "GET /\nPOST /login\nGET /health\n")
        : chunk(3000, 4000, "GET /old\n");
    render(<LogsManager domain="site.test" initialData={listing} />);

    fireEvent.click(screen.getByText("nginx/access.log"));
    const dialog = await screen.findByRole("dialog", {
      name: "nginx/access.log",
    });
    expect(calls[0].body).toEqual({
      action: "read",
      name: "nginx/access.log",
      limit: 524288,
    });
    expect(
      within(dialog).getByText(/Showing the newest 1000 B of 4.9 KB/),
    ).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText("Search loaded lines"), {
      target: { value: "get" },
    });
    expect(
      within(dialog).getByLabelText("Contents of nginx/access.log"),
    ).toHaveTextContent("GET / GET /health");
    expect(within(dialog).getByText(/2 matching lines/)).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText("Search loaded lines"), {
      target: { value: "" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Load older" }));
    await waitFor(() =>
      expect(
        within(dialog).getByLabelText("Contents of nginx/access.log"),
      ).toHaveTextContent(/^GET \/old GET \//),
    );
    expect(calls[1].body).toEqual({
      action: "read",
      name: "nginx/access.log",
      offset: 0,
      limit: 4000,
      inode: 42,
    });
  });

  it("follows new entries from the end of the loaded text", async () => {
    respond = (call) =>
      call.body?.follow
        ? chunk(5000, 5010, "GET /new\n", 5010)
        : chunk(4000, 5000, "GET /\n");
    render(<LogsManager domain="site.test" initialData={listing} />);
    fireEvent.click(screen.getByText("nginx/access.log"));
    const dialog = await screen.findByRole("dialog", {
      name: "nginx/access.log",
    });

    vi.useFakeTimers();
    fireEvent.click(within(dialog).getByRole("button", { name: "Follow" }));
    expect(
      within(dialog).getByRole("button", { name: "Following" }),
    ).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(calls.at(-1)?.body).toEqual({
      action: "read",
      name: "nginx/access.log",
      offset: 5000,
      follow: true,
      inode: 42,
    });
    expect(
      within(dialog).getByLabelText("Contents of nginx/access.log"),
    ).toHaveTextContent("GET / GET /new");
  });

  it("clears a log after confirmation and refreshes the list", async () => {
    respond = (call) =>
      call.method === "GET"
        ? listing
        : { name: ".pm2/app-out.log", cleared: true };
    render(<LogsManager domain="site.test" initialData={listing} />);

    fireEvent.click(screen.getByRole("button", { name: "Clear app-out.log" }));
    const confirm = screen.getByRole("dialog", { name: "Clear log" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Clear log" }));

    await waitFor(() =>
      expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]),
    );
    expect(calls[0].body).toEqual({
      action: "clear",
      name: ".pm2/app-out.log",
    });
  });
});
