// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronManager, type CronJob } from "./cron-manager";

type Call = { method: string; body?: Record<string, unknown> };
let calls: Call[] = [];
let jobs: CronJob[] = [];

const scheduler: CronJob = {
  id: "1",
  schedule: "*/5 * * * *",
  expression: "*/5 * * * * site php artisan schedule:run",
  command: "php artisan schedule:run",
};
const cleanup_: CronJob = {
  id: "2",
  schedule: "0 3 * * *",
  expression: "0 3 * * * site # rm -rf tmp/cache",
  command: "rm -rf tmp/cache",
  paused: true,
};

function respond(call: Call) {
  if (call.method === "GET")
    return { sitePath: "/home/site/htdocs/app", items: jobs };
  switch (call.body?.action) {
    case "history":
      return {
        runs: [{ id: "1", startedAt: Math.floor(Date.now() / 1000) - 300 }],
      };
    case "pause":
    case "resume":
      jobs = jobs.map((job) =>
        job.id === call.body?.id
          ? { ...job, paused: call.body?.action === "pause" }
          : job,
      );
      return {};
    case "run":
      return {
        run: {
          exitCode: 0,
          timedOut: false,
          stdout: "Running scheduled tasks.\n",
          stderr: "",
          durationMs: 1200,
        },
      };
    default:
      return {};
  }
}

beforeEach(() => {
  calls = [];
  jobs = [scheduler, cleanup_];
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
  vi.unstubAllGlobals();
});

function show() {
  render(
    <CronManager
      domain="site.example.test"
      initialData={{ sitePath: "/home/site/htdocs/app", items: jobs }}
    />,
  );
  return {
    row: (index: number) => within(screen.getAllByRole("listitem")[index]),
  };
}

describe("CronManager", () => {
  it("shows readable schedules, paused jobs and when each last started", async () => {
    const { row } = show();
    expect(row(0).getByText("Every 5 minutes")).toBeInTheDocument();
    expect(row(1).getByText("Daily at 03:00")).toBeInTheDocument();
    expect(row(1).getByText("Paused")).toBeInTheDocument();
    expect(row(0).queryByText("Paused")).not.toBeInTheDocument();
    expect(
      await row(0).findByText("Last started 5 min ago"),
    ).toBeInTheDocument();
    expect(
      row(1).getByText("Not started by cron in the past 8 days"),
    ).toBeInTheDocument();
    expect(calls).toEqual([{ method: "POST", body: { action: "history" } }]);
  });

  it("pauses a job and shows it paused after the list refreshes", async () => {
    const { row } = show();
    fireEvent.click(row(0).getByRole("button", { name: "Pause" }));
    expect(await row(0).findByText("Paused")).toBeInTheDocument();
    expect(row(0).getByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(calls).toContainEqual({
      method: "POST",
      body: { action: "pause", id: "1" },
    });
    expect(calls.at(-1)?.method).toBe("GET");
  });

  it("runs a job once after confirming and shows its output", async () => {
    const { row } = show();
    fireEvent.click(row(0).getByRole("button", { name: "Run now" }));
    const confirm = screen.getByRole("dialog", { name: "Run this job now?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Run now" }));
    const result = await screen.findByRole("dialog", {
      name: "The job finished",
    });
    expect(within(result).getByText("Exit code 0")).toBeInTheDocument();
    expect(within(result).getByText("Took 1 s")).toBeInTheDocument();
    expect(within(result).getByLabelText("Output")).toHaveTextContent(
      "Running scheduled tasks.",
    );
    expect(within(result).queryByLabelText("Errors")).not.toBeInTheDocument();
    expect(calls).toContainEqual({
      method: "POST",
      body: { action: "run", id: "1" },
    });
  });

  it("checks the schedule before saving an edited job", async () => {
    const { row } = show();
    fireEvent.click(row(1).getByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Edit cron job" });
    expect(
      within(dialog).getByText(
        "This job is paused and stays paused after you save.",
      ),
    ).toBeInTheDocument();
    const schedule = within(dialog).getByLabelText("Schedule");
    expect(schedule).toHaveValue("0 3 * * *");
    expect(within(dialog).queryByText("Command templates")).toBeNull();

    fireEvent.change(schedule, { target: { value: "* * *" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Use five fields",
    );
    expect(calls.some((call) => call.body?.action === "edit")).toBe(false);

    fireEvent.click(within(dialog).getByRole("button", { name: "Hourly" }));
    expect(within(dialog).getByText("Every hour")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Command"), {
      target: { value: "date +%F" },
    });
    expect(
      within(dialog).getByText(/Write \\% for a literal percent sign/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Edit cron job" }),
      ).toBeNull(),
    );
    expect(calls).toContainEqual({
      method: "POST",
      body: {
        action: "edit",
        id: "2",
        schedule: "0 * * * *",
        command: "date +%F",
      },
    });
  });

  it("deletes a job only after confirmation", async () => {
    const { row } = show();
    fireEvent.click(row(1).getByRole("button", { name: "Delete" }));
    const confirm = screen.getByRole("dialog", {
      name: "Delete this cron job?",
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(calls.some((call) => call.body?.action === "delete")).toBe(false);

    fireEvent.click(row(1).getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Delete this cron job?" }),
      ).getByRole("button", { name: "Delete job" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Delete this cron job?" }),
      ).toBeNull(),
    );
    expect(calls).toContainEqual({
      method: "POST",
      body: { action: "delete", id: "2" },
    });
  });
});
