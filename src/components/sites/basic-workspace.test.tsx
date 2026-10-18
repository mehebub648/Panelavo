// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
