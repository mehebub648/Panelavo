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
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudPanelUser, PanelRole } from "@/types/cloudpanel";
import { connectApps } from "../../../apps/registry/connect-apps.mjs";
import { McpSetupGuide, mcpAccessSummary } from "./mcp-setup-guide";

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock("sonner", () => ({
  toast: toastMocks,
}));

vi.mock("@/components/ui/copy-value", () => ({
  CopyValue: ({ children }: { children: React.ReactNode }) => (
    <button type="button">{children}</button>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function user(panelRole: PanelRole): CloudPanelUser {
  return {
    id: "1",
    username: "demo",
    panelRole,
    canCreateSites: panelRole !== "user",
  };
}

describe("AI access guide", () => {
  it("explains each user's effective Panelavo access", () => {
    expect(mcpAccessSummary("super-admin").title).toBe(
      "All websites and repairs",
    );
    expect(mcpAccessSummary("manager").title).toBe("All websites");
    expect(mcpAccessSummary("admin").title).toBe("Your websites");
    expect(mcpAccessSummary("user").detail).toContain("view-only");
  });

  it("shows the steps of the chosen app for this panel's own address", () => {
    render(
      <McpSetupGuide
        user={user("admin")}
        initialConnections={[]}
        mcpUrl="https://panel.example.com/mcp"
      />,
    );

    // ChatGPT first, with the address to paste.
    expect(screen.getByRole("link", { name: "Open ChatGPT plugins" })).toHaveAttribute(
      "href",
      "https://chatgpt.com/plugins",
    );
    expect(screen.getByText("https://panel.example.com/mcp")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^Claude Web/ }));
    const claude = new URL(
      screen.getByRole("link", { name: "Add to Claude" }).getAttribute("href")!,
    );
    expect(claude.origin).toBe("https://claude.ai");
    expect(claude.searchParams.get("connectorUrl")).toBe(
      "https://panel.example.com/mcp",
    );

    fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
    expect(
      screen.getByText("codex mcp add panelavo --url https://panel.example.com/mcp"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /^Codex/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    expect(screen.getByText(/Problems are reported for you/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Panelavo Cloud" })).toHaveAttribute(
      "href",
      "https://panelavo.cloud/chatgpt",
    );
    expect(screen.queryByText(/Bearer token/i)).not.toBeInTheDocument();
  });

  it("falls back to the address in the browser", () => {
    render(<McpSetupGuide user={user("admin")} initialConnections={[]} />);
    expect(screen.getByText("http://localhost:3000/mcp")).toBeVisible();
  });

  it("builds editor links that carry only the address", () => {
    const apps = connectApps("https://panel.example.com/mcp");
    const href = (id: string) =>
      apps
        .find((app) => app.id === id)!
        .steps.find((step) => step.link)!.link!.href;
    const cursor = new URL(href("cursor")).searchParams;
    expect(cursor.get("name")).toBe("panelavo");
    expect(JSON.parse(atob(cursor.get("config")!))).toEqual({
      url: "https://panel.example.com/mcp",
    });
    expect(
      JSON.parse(decodeURIComponent(href("vscode").split("?")[1])),
    ).toEqual({
      name: "panelavo",
      type: "http",
      url: "https://panel.example.com/mcp",
    });
  });

  it("keeps the earlier connection and plugin downloads collapsed", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["zip"]),
    });
    vi.stubGlobal("fetch", fetchMock);
    // jsdom has no object URLs or download navigation.
    Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:plugin"),
      revokeObjectURL: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    render(
      <McpSetupGuide
        user={user("admin")}
        initialConnections={[]}
        pluginDownloadUrl="/download/panelavo-plugin.zip"
      />,
    );

    const summary = screen.getByText("Plugin downloads and earlier connections");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(
      screen.getByRole("link", { name: "Open Panelavo plugin" }),
    ).toHaveAttribute("rel", "noopener noreferrer");
    expect(
      screen.getByText("http://localhost:3000/connect/openai/mcp"),
    ).toBeVisible();
    expect(
      screen.getByText("/plugin install panelavo@panelavo-local"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Download Claude Code plugin" }),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/download/panelavo-plugin.zip?client=claude",
        { cache: "no-store" },
      ),
    );
    await waitFor(() =>
      expect(toastMocks.success).toHaveBeenCalledWith(
        "Panelavo Claude Code plugin downloaded",
      ),
    );
    expect(click).toHaveBeenCalled();
    click.mockRestore();
  });

  it("reports the hosted service prerequisite instead of saving a broken ZIP", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          error: {
            message:
              "A server administrator must set PANELAVO_PLUGIN_ENABLED=1 and reload Panelavo.",
          },
        }),
      }),
    );
    render(
      <McpSetupGuide
        user={user("admin")}
        initialConnections={[]}
        pluginDownloadUrl="/download/panelavo-plugin.zip"
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Download Codex plugin" }),
    );

    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledWith(
        expect.stringContaining("PANELAVO_PLUGIN_ENABLED=1"),
      ),
    );
  });

  it("keeps an existing compatible grant visible and revocable", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ success: true, data: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <McpSetupGuide
        user={user("admin")}
        initialConnections={[
          {
            id: "3b0c4b0f-e4de-49ba-8aa7-b146675cd752",
            clientId: "existing-client",
            clientName: "Existing Codex",
            kind: "personal-token",
            createdAt: Date.now(),
            expiresAt: Date.now() + 86_400_000,
          },
        ]}
      />,
    );

    expect(screen.getByText("Existing Codex")).toBeInTheDocument();
    expect(screen.getByText(/Existing access grant/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const disconnectButtons = screen.getAllByRole("button", {
      name: "Disconnect",
    });
    fireEvent.click(disconnectButtons.at(-1)!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/profile/mcp-connections",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});
