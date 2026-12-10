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
import { afterEach, expect, it, vi } from "vitest";
import { BackupsManager } from "./backups-manager";
import { CreateSiteForm } from "./create-site-form";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("shows backup creation and protection failure ahead of optional setup", () => {
  render(
    <BackupsManager
      domain="example.test"
      canWrite
      initialData={{
        path: "/home/fixture/backups",
        items: [],
        schedule: {
          enabled: true,
          frequency: "daily",
          hour: 2,
          retention: 10,
          lastOutcome: "failed",
          lastMessage: "Backup needs attention.",
        },
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "Create backup" })).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Backup needs attention.",
  );
  expect(
    screen.getByText("Schedule and off-site copies").closest("details"),
  ).not.toHaveAttribute("open");
  const endpoint = screen.getByLabelText("HTTPS endpoint");
  expect(endpoint).not.toBeVisible();
  fireEvent.click(screen.getByText("Schedule and off-site copies"));
  expect(endpoint).toBeVisible();
});
it("defaults new sites to a neutral group and generates server access without extra basic steps", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          options: {
            allowedTypes: ["static"],
            phpVersions: [],
            nodeVersions: [],
            pythonVersions: [],
            vhostTemplates: [],
          },
          categories: [
            {
              id: "client",
              label: "Client projects",
              start: 20000,
              end: 20999,
              nextId: 20001,
            },
            {
              id: "reserved",
              label: "General projects",
              start: 26000,
              end: 29999,
              nextId: 26000,
            },
          ],
          baseDomain: "example.test",
          serverIp: "192.0.2.1",
        },
      }),
    }),
  );
  render(<CreateSiteForm />);
  fireEvent.click(await screen.findByRole("button", { name: /Static HTML/ }));
  expect(screen.getByLabelText("Project group")).toHaveValue("reserved");
  expect(
    (screen.getByLabelText("Site user password") as HTMLInputElement).value,
  ).toHaveLength(24);
  expect(
    screen
      .getByText("Advanced: project group and generated address")
      .closest("details"),
  ).not.toHaveAttribute("open");
  expect(
    screen.getByText("Advanced: server account access").closest("details"),
  ).not.toHaveAttribute("open");
  expect(screen.getByRole("button", { name: /Create website/ })).toBeEnabled();
});

it("includes a valid domain draft when website creation is submitted directly", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: {
          options: {
            allowedTypes: ["static"],
            phpVersions: [],
            nodeVersions: [],
            pythonVersions: [],
            vhostTemplates: [],
          },
          categories: [
            {
              id: "reserved",
              label: "General projects",
              start: 26000,
              end: 29999,
              nextId: 26000,
            },
          ],
          baseDomain: "example.test",
          serverIp: "192.0.2.1",
        },
      }),
    })
    .mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: {
          site: { domain: "site-26000.192.0.2.1.example.test", type: "static" },
        },
      }),
    });
  vi.stubGlobal("fetch", fetchMock);
  render(<CreateSiteForm />);
  fireEvent.click(await screen.findByRole("button", { name: /Static HTML/ }));
  fireEvent.change(screen.getByLabelText("Your domains (optional)"), {
    target: { value: "customer.example" },
  });
  fireEvent.click(screen.getByRole("button", { name: /Create website/ }));

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
    aliases: ["customer.example", "www.customer.example"],
  });
});

it("blocks backup retries when the server response is interrupted", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      json: async () => Promise.reject(new SyntaxError("HTML response")),
    }),
  );
  render(
    <BackupsManager
      domain="example.test"
      canWrite
      initialData={{
        path: "/home/fixture/backups",
        items: [],
        databases: ["customer_db"],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
  fireEvent.change(screen.getByLabelText("Note (optional)"), {
    target: { value: "before migration" },
  });
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "Create backup" })).getByRole(
      "button",
      { name: "Create backup" },
    ),
  );

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Backup operation outcome unknown",
  );
  expect(screen.getByRole("button", { name: "Create backup" })).toBeDisabled();
  expect(screen.getByText(/website files, 1 database/)).toBeVisible();
  expect(screen.getByText(/Databases: customer_db/)).toHaveTextContent(
    "Note: before migration",
  );
});

it("blocks backup changes and submits the retained recovery snapshot", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    json: async () => ({
      success: true,
      data: {
        path: "/home/fixture/backups",
        items: [],
        databases: [],
      },
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  render(
    <BackupsManager
      domain="example.test"
      canWrite
      initialData={{
        path: "/home/fixture/backups",
        items: [],
        databases: [],
        unresolvedRestore: {
          recoveryBackupId: "recovery-before-restore",
          sourceBackupId: "backup-requested",
          state: "recovery-failed",
          startedAt: "2026-10-23T00:00:00Z",
          completedStages: ["files"],
          failure: "Database recovery needs another attempt.",
        },
      }}
    />,
  );

  expect(screen.getByRole("alert")).toHaveTextContent(
    "Restore recovery required",
  );
  expect(screen.getByRole("button", { name: "Create backup" })).toBeDisabled();
  fireEvent.click(
    screen.getByRole("button", { name: "Recover pre-restore state" }),
  );

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
    action: "recover",
    id: "recovery-before-restore",
  });
  await waitFor(() =>
    expect(
      screen.queryByText("Restore recovery required"),
    ).not.toBeInTheDocument(),
  );
});
