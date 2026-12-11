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
import {
  DatabaseImportDialog,
  DatabasePasswordDialog,
  validDumpPath,
} from "./database-tools";

const endpoint = "/api/sites/app.example.com/sections/databases";
let bodies: Record<string, unknown>[] = [];
let reply: { success: boolean; data?: unknown; error?: { message: string } };

beforeEach(() => {
  bodies = [];
  reply = { success: true, data: {} };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(reply), {
        status: reply.success ? 200 : 400,
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("validDumpPath", () => {
  it("accepts .sql and .sql.gz files below the home folder only", () => {
    expect(validDumpPath("htdocs/dump.sql.gz")).toBe(true);
    expect(validDumpPath("/backup.SQL")).toBe(true);
    expect(validDumpPath("htdocs/")).toBe(false);
    expect(validDumpPath("dump.zip")).toBe(false);
    expect(validDumpPath("../other/dump.sql")).toBe(false);
    expect(validDumpPath("a//dump.sql")).toBe(false);
  });
});

describe("DatabaseImportDialog", () => {
  it("imports only after a dump path and the typed database name", async () => {
    reply = { success: true, data: { backupId: "20261211-010203" } };
    const onImported = vi.fn();
    const onClose = vi.fn();
    render(
      <DatabaseImportDialog
        endpoint={endpoint}
        database="app-db"
        onClose={onClose}
        onImported={onImported}
      />,
    );
    const submit = screen.getByRole("button", { name: "Import" });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Dump file"), {
      target: { value: "htdocs/dump.sql.gz" },
    });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/to continue/), {
      target: { value: "app-db" },
    });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onImported).toHaveBeenCalled();
    expect(bodies).toEqual([
      { action: "import", name: "app-db", path: "htdocs/dump.sql.gz" },
    ]);
  });

  it("keeps the dialog open with the server's message when the import fails", async () => {
    reply = {
      success: false,
      error: { message: "Access denied to database 'mysql'." },
    };
    const onClose = vi.fn();
    render(
      <DatabaseImportDialog
        endpoint={endpoint}
        database="app-db"
        onClose={onClose}
        onImported={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Dump file"), {
      target: { value: "dump.sql" },
    });
    fireEvent.change(screen.getByLabelText(/to continue/), {
      target: { value: "app-db" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Access denied to database 'mysql'.",
    );
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("DatabasePasswordDialog", () => {
  it("sets a new password for the chosen user and shows it once", async () => {
    reply = {
      success: true,
      data: { user: "reports", password: "N3w-Secret_value" },
    };
    render(
      <DatabasePasswordDialog
        endpoint={endpoint}
        database="app-db"
        users={["app-user", "reports"]}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Database user"), {
      target: { value: "reports" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set a new password" }));
    expect(await screen.findByLabelText("New password")).toHaveTextContent(
      "N3w-Secret_value",
    );
    expect(
      screen.getByText(/old password no longer works/),
    ).toBeInTheDocument();
    expect(bodies).toEqual([
      { action: "rotate-password", name: "app-db", user: "reports" },
    ]);
  });
});
