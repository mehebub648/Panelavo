import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AppError } from "@/server/cloudpanel/errors";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  pluginUrls: vi.fn(),
  buildPanelavoPluginZip: vi.fn(),
  buildPanelavoClaudePluginZip: vi.fn(),
}));

vi.mock("@/server/auth/require-user", () => ({
  requireUser: mocks.requireUser,
}));
vi.mock("@/server/plugin/config", () => ({
  pluginUrls: mocks.pluginUrls,
}));
vi.mock("@/server/plugin/package", () => ({
  CLOUD_PLUGIN_CONNECTION: {
    origin: "https://panelavo.cloud",
    resource: "https://panelavo.cloud/mcp",
  },
  buildPanelavoPluginZip: mocks.buildPanelavoPluginZip,
  buildPanelavoClaudePluginZip: mocks.buildPanelavoClaudePluginZip,
}));

import { GET } from "./route";

describe("Panelavo plugin download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ user: { id: "user-1" } });
    mocks.pluginUrls.mockReturnValue({
      origin: "https://selected.panel.example",
      resource: "https://selected.panel.example/connect/openai/mcp",
    });
    mocks.buildPanelavoPluginZip.mockResolvedValue(Buffer.from("plugin-zip"));
    mocks.buildPanelavoClaudePluginZip.mockResolvedValue(
      Buffer.from("claude-zip"),
    );
  });

  it("packages the Claude Code plugin for the Panelavo account", async () => {
    const response = await GET(
      new NextRequest(
        "https://selected.panel.example/api/profile/panelavo-plugin?client=claude",
      ),
    );
    expect(mocks.requireUser).toHaveBeenCalled();
    expect(mocks.pluginUrls).not.toHaveBeenCalled();
    expect(mocks.buildPanelavoClaudePluginZip).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "https://panelavo.cloud/mcp" }),
    );
    expect(mocks.buildPanelavoPluginZip).not.toHaveBeenCalled();
    expect(response.headers.get("content-disposition")).toContain(
      "panelavo-claude-plugin.zip",
    );
  });

  it("rejects an unknown package client", async () => {
    const response = await GET(
      new NextRequest(
        "https://selected.panel.example/api/profile/panelavo-plugin?client=other",
      ),
    );
    expect(response.status).toBe(400);
    expect(mocks.buildPanelavoPluginZip).not.toHaveBeenCalled();
    expect(mocks.buildPanelavoClaudePluginZip).not.toHaveBeenCalled();
  });

  it("rejects an unknown connection", async () => {
    const response = await GET(
      new NextRequest(
        "https://selected.panel.example/api/profile/panelavo-plugin?connection=other",
      ),
    );
    expect(response.status).toBe(400);
    expect(mocks.buildPanelavoPluginZip).not.toHaveBeenCalled();
  });

  it("requires a panel user and packages the panel's hosted connection on request", async () => {
    const request = new NextRequest(
      "https://selected.panel.example/api/profile/panelavo-plugin?connection=panel",
    );
    const response = await GET(request);

    expect(mocks.requireUser).toHaveBeenCalledWith({
      allowDuringUpdate: true,
    });
    expect(mocks.pluginUrls).toHaveBeenCalledWith(request);
    expect(mocks.buildPanelavoPluginZip).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: "https://selected.panel.example/connect/openai/mcp",
      }),
    );
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toContain(
      "panelavo-plugin.zip",
    );
  });

  it("returns the hosted-service prerequisite without creating an archive", async () => {
    mocks.pluginUrls.mockImplementationOnce(() => {
      throw new AppError(
        "INVALID_REQUEST",
        "A server administrator must set PANELAVO_PLUGIN_ENABLED=1 and reload Panelavo.",
        404,
      );
    });

    const response = await GET(
      new NextRequest(
        "https://selected.panel.example/api/profile/panelavo-plugin?connection=panel",
      ),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          message: expect.stringContaining("PANELAVO_PLUGIN_ENABLED=1"),
        }),
      }),
    );
    expect(mocks.buildPanelavoPluginZip).not.toHaveBeenCalled();
  });
});
