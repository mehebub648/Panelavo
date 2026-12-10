// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationDelivery } from "@/server/notifications/history";
import { NotificationManager } from "./notification-manager";

const settings = {
  smtp: {
    enabled: true,
    host: "smtp.example.test",
    port: 587,
    secure: false,
    username: "panel",
    password: "",
    hasPassword: true,
    from: "panel@example.test",
    to: "ops@example.test",
  },
  webhook: { enabled: false, url: "" },
  mutedTopics: ["panel-updates" as const],
};

const failed: NotificationDelivery = {
  id: "11111111-1111-4111-8111-111111111111",
  event: "deployments.failed",
  title: "Deployment failed for site.test",
  message: "Install dependencies failed.",
  severity: "critical",
  site: "site.test",
  occurredAt: new Date().toISOString(),
  channels: {
    email: {
      status: "failed",
      attempts: 3,
      at: new Date().toISOString(),
      error: "Invalid login: 535",
    },
  },
};

let requests: { url: string; method: string; body?: unknown }[] = [];
let replies: unknown[] = [];

beforeEach(() => {
  requests = [];
  replies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({ success: true, data: replies.shift() ?? {} }),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NotificationManager", () => {
  it("saves which alert topics are switched off", async () => {
    replies.push({ smtp: { hasPassword: true } });
    render(<NotificationManager initialSettings={settings} />);
    expect(
      screen.getByLabelText("Panelavo update available"),
    ).not.toBeChecked();
    fireEvent.click(screen.getByLabelText("Deployment failed"));
    fireEvent.click(screen.getByLabelText("Panelavo update available"));
    fireEvent.click(screen.getByRole("button", { name: "Save notifications" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      url: "/api/notifications/settings",
      method: "PUT",
      body: { mutedTopics: ["deployments"] },
    });
  });

  it("shows failed deliveries with their error and retries them", async () => {
    replies.push({
      ...failed,
      channels: {
        email: { status: "sent", attempts: 4, at: new Date().toISOString() },
      },
    });
    render(
      <NotificationManager
        initialSettings={settings}
        initialDeliveries={[failed]}
      />,
    );
    expect(screen.getByText("Email: failed after 3 tries")).toBeInTheDocument();
    expect(screen.getByText("Email: Invalid login: 535")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Retry Deployment failed for site.test",
      }),
    );
    expect(
      await screen.findByText("Email: sent after 4 tries"),
    ).toBeInTheDocument();
    expect(requests[0]).toMatchObject({
      url: "/api/notifications/deliveries",
      method: "POST",
      body: { id: failed.id },
    });
    expect(
      screen.queryByRole("button", { name: /^Retry / }),
    ).not.toBeInTheDocument();
  });

  it("explains an empty history", () => {
    render(<NotificationManager initialSettings={null} />);
    expect(
      screen.getByText("No notifications have been sent yet."),
    ).toBeInTheDocument();
  });
});
