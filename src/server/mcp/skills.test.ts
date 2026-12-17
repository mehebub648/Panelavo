import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/cloudpanel", () => ({ getCloudPanelClient: vi.fn() }));

import { GUIDE_TOPICS, withPanelavoSkills } from "./skills";
import { createPanelavoMcpServer } from "./server";

const root = "plugins/panelavo/skills";
const read = (name: string) =>
  readFileSync(path.join(root, name, "SKILL.md"), "utf8").replaceAll("\r\n", "\n");
// Offered by Panelavo Cloud rather than by one server.
const CLOUD_TOOLS = [
  "panelavo_available_actions",
  "panelavo_change_server",
  "panelavo_connected_servers",
  "panelavo_list_websites",
  "panelavo_read_server",
  "panelavo_ssh_command",
];

async function connect() {
  process.env.SESSION_SECRET ??= "s".repeat(64);
  const server = await withPanelavoSkills(
    createPanelavoMcpServer(
      {
        user: {
          id: "1",
          username: "owner",
          panelRole: "super-admin",
          role: "admin",
          canCreateSites: true,
          status: true,
        },
        cloudPanel: { cookies: {} },
        authentication: "mcp",
        credentialId: "grant",
      } as never,
      { scopes: ["panelavo:access", "panelavo:server-admin"] },
    ),
  );
  const client = new Client({ name: "skills", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("Panelavo skills", () => {
  it("has one valid skill per guide topic", () => {
    expect(readdirSync(root).sort()).toEqual([...GUIDE_TOPICS].sort());
    for (const name of GUIDE_TOPICS) {
      const [, frontmatter] = read(name).split("---\n");
      expect(frontmatter).toContain(`name: ${name}\n`);
      const description = frontmatter.match(/^description: (.+)$/m)![1];
      expect(description.length).toBeGreaterThan(80);
      expect(description.length).toBeLessThanOrEqual(1024);
      // ": " would end a plain YAML value.
      expect(description).not.toContain(": ");
      expect(read(name).split("\n").length).toBeLessThan(500);
    }
  });

  it("names only tools that exist", async () => {
    const client = await connect();
    const known = new Set([
      ...CLOUD_TOOLS,
      ...(await client.listTools()).tools.map((tool) => tool.name),
    ]);
    for (const name of GUIDE_TOPICS)
      for (const [tool] of read(name).matchAll(/panelavo_[a-z0-9_]+/g))
        expect(known, `${tool} in ${name}`).toContain(tool);
    await client.close();
  });

  it("is served with the connection and through the guide tool", async () => {
    const client = await connect();
    expect(JSON.stringify(client.getServerCapabilities())).toContain(
      "io.modelcontextprotocol/skills",
    );
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      GUIDE_TOPICS.map((name) => `skill://${name}/SKILL.md`).sort(),
    );
    const guide = await client.callTool({
      name: "panelavo_get_guide",
      arguments: { topic: "deploy-website" },
    });
    expect(guide.content).toEqual([
      {
        type: "text",
        text: readFileSync(path.join(root, "deploy-website", "SKILL.md"), "utf8"),
      },
    ]);
    const refused = await client.callTool({
      name: "panelavo_get_guide",
      arguments: { topic: "../../package.json" },
    });
    expect(refused.isError).toBe(true);
    await client.close();
  });
});

describe("plugin marketplaces", () => {
  const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

  it("offers the plugin folder to Claude Code and Codex at one version", () => {
    const portable = json("plugins/panelavo/plugin.json");
    const claude = json("plugins/panelavo/.claude-plugin/plugin.json");
    expect(claude.version).toBe(portable.version);
    expect(claude.mcpServers.panelavo).toEqual({
      type: "http",
      url: json("plugins/panelavo/mcp.json").mcpServers.panelavo.url,
    });
    const [forClaude] = json(".claude-plugin/marketplace.json").plugins;
    expect(forClaude.name).toBe(claude.name);
    expect(existsSync(forClaude.source)).toBe(true);
    const [forCodex] = json(".agents/plugins/marketplace.json").plugins;
    expect(forCodex.name).toBe(portable.name);
    expect(existsSync(forCodex.source.path)).toBe(true);
  });
});
