import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLOUD_PLUGIN_CONNECTION,
  buildPanelavoClaudePluginZip,
  buildPanelavoPluginZip,
} from "./package";

const skillNames = readdirSync("plugins/panelavo/skills");

function storedFiles(archive: Buffer) {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const size = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    files.set(
      archive.subarray(nameStart, dataStart - extraLength).toString("utf8"),
      archive.subarray(dataStart, dataStart + size),
    );
    offset = dataStart + size;
  }
  return files;
}

describe("downloadable Panelavo plugin", () => {
  it("exports a distinct public identity without changing the local package identity", async () => {
    const connection = {
      origin: "https://connect.panelavo.cloud",
      resource: "https://connect.panelavo.cloud/connect/openai/mcp",
    };
    const publicFiles = storedFiles(
      await buildPanelavoPluginZip({
        ...connection,
        packageName: "panelavo-cloud",
      }),
    );
    expect(
      [...publicFiles.keys()].every((name) =>
        name.startsWith("panelavo-cloud/"),
      ),
    ).toBe(true);
    expect(
      JSON.parse(
        publicFiles.get("panelavo-cloud/plugin.json")!.toString("utf8"),
      ).name,
    ).toBe("panelavo-cloud");
    const localFiles = storedFiles(await buildPanelavoPluginZip(connection));
    expect(
      JSON.parse(
        localFiles.get("panelavo-servers/plugin.json")!.toString("utf8"),
      ).name,
    ).toBe("panelavo-servers");
  });
  it("packages one portable plugin with its hosted connection and guidance", async () => {
    const archive = await buildPanelavoPluginZip({
      origin: "https://selected.panel.example",
      resource: "https://selected.panel.example/connect/openai/mcp",
    });
    const files = storedFiles(archive);

    expect(Array.from(files.keys()).sort()).toEqual(
      [
        "panelavo-servers/assets/icon.png",
        "panelavo-servers/assets/icon-dark.png",
        "panelavo-servers/mcp.json",
        "panelavo-servers/plugin.json",
        ...skillNames.map((name) => `panelavo-servers/skills/${name}/SKILL.md`),
      ].sort(),
    );
    expect(files.get("panelavo-servers/mcp.json")!.toString("utf8")).toContain(
      "https://selected.panel.example/connect/openai/mcp",
    );
    expect(
      JSON.parse(files.get("panelavo-servers/mcp.json")!.toString("utf8")),
    ).toMatchObject({
      mcpServers: {
        panelavo: {
          extensions: {
            "com.openai": {
              auth: {
                type: "oauth",
                client: { mode: "dcr" },
                baseScopes: ["panelavo:access"],
              },
            },
          },
        },
      },
    });
    expect(
      files.get("panelavo-servers/plugin.json")!.toString("utf8"),
    ).toContain("https://selected.panel.example/connect/privacy");
    const skill = skillNames
      .map((name) =>
        files.get(`panelavo-servers/skills/${name}/SKILL.md`)!.toString("utf8"),
      )
      .join("\n");
    expect(skill).toContain("default application port matches the site id");
    expect(skill).toContain("Inspection is read-only");
    expect(skill).toContain("without asking for another confirmation");
    expect(skill).toContain("ask the user in chat whether to proceed");
    expect(skill).toContain("Panelavo enforces this rule on the server");
    expect(skill).toContain("panelavo_report_issue");
    expect(skill).toContain("`bug`");
    expect(skill).toContain("`limitation`");
    expect(skill).toContain("`improvement`");
    expect(skill).toContain("unless the user opts out");
    expect(skill).toContain("Do not upload raw logs, files, conversation transcripts");
    expect(skill).toContain('`status: "received"` and `reportId`');
    expect(skill).toContain("avoid retry loops");
    expect(skill).not.toContain("Exact approvals are one-use");
    expect(archive.readUInt32LE(archive.length - 22)).toBe(0x06054b50);
  });

  it("keeps public upload metadata portable, complete where confirmed, and free of private bindings", async () => {
    const files = storedFiles(
      await buildPanelavoPluginZip({
        origin: "https://selected.panel.example",
        resource: "https://selected.panel.example/connect/openai/mcp",
      }),
    );
    const manifest = JSON.parse(
      files.get("panelavo-servers/plugin.json")!.toString("utf8"),
    );
    const openai = manifest.extensions["com.openai"];
    const listing = openai.interface;
    expect(manifest.apps).toBeUndefined();
    expect(openai.apps).toBeUndefined();
    expect(manifest.hooks).toBeUndefined();
    expect(files.has("panelavo-servers/.app.json")).toBe(false);
    expect(files.has("panelavo-servers/.codex-plugin/plugin.json")).toBe(false);
    expect(listing.shortDescription.length).toBeLessThanOrEqual(30);
    expect(listing.developerName).toBe("Mehebub Mukut");
    expect(openai.publication.countries).toEqual([]);
    expect(openai.publication.release_notes).toContain("Install → Connect");
    expect(openai.review.commerce).toBe(false);
    expect(openai.review.demo_recording_url).toBeUndefined();
    expect(openai.review.test_cases.positive).toHaveLength(8);
    expect(openai.review.test_cases.negative).toHaveLength(4);
    expect(openai.review.test_cases.positive).toContainEqual(
      expect.objectContaining({
        tools_triggered: "panelavo_list_websites, panelavo_report_issue",
      }),
    );
    for (const test of openai.review.test_cases.positive) {
      for (const field of [
        "description",
        "prompt",
        "tools_triggered",
        "expected_behavior",
      ])
        expect(test[field]).toEqual(expect.any(String));
      expect(test.expected_behavior).not.toContain("my sample website");
    }
    for (const field of [
      "websiteURL",
      "supportURL",
      "privacyPolicyURL",
      "termsOfServiceURL",
    ])
      expect(listing[field]).toMatch(
        /^https:\/\/selected\.panel\.example\/connect(?:\/|$)/,
      );
    const config = JSON.parse(
      files.get("panelavo-servers/mcp.json")!.toString("utf8"),
    );
    expect(Object.keys(config.mcpServers)).toEqual(["panelavo"]);
    expect(config.mcpServers.panelavo.headers).toBeUndefined();
    expect(
      config.mcpServers.panelavo.extensions["com.openai"].auth.client,
    ).toEqual({ mode: "dcr" });
    const icon = files.get(
      `panelavo-servers/${listing.logo.replace(/^\.\//, "")}`,
    )!;
    expect(listing.composerIcon).toBe(listing.logo);
    expect(icon.subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    expect(icon.readUInt32BE(16)).toBe(512);
    expect(icon.readUInt32BE(20)).toBe(512);
    expect(icon.length).toBeLessThan(5 * 1024 * 1024);
    expect(listing.composerIconDark).toBe(listing.logoDark);
    const darkIcon = files.get(
      `panelavo-servers/${listing.logoDark.replace(/^\.\//, "")}`,
    )!;
    expect(darkIcon.subarray(0, 8)).toEqual(icon.subarray(0, 8));
    expect(darkIcon.readUInt32BE(16)).toBe(512);
    expect(darkIcon.readUInt32BE(20)).toBe(512);
    expect(darkIcon.equals(icon)).toBe(false);
  });

  it("packages a Claude Code marketplace with the same hosted connection and skill", async () => {
    const archive = await buildPanelavoClaudePluginZip({
      origin: "https://selected.panel.example",
      resource: "https://selected.panel.example/connect/openai/mcp",
    });
    const files = storedFiles(archive);
    expect([...files.keys()].sort()).toEqual(
      [
        "panelavo-claude/.claude-plugin/marketplace.json",
        "panelavo-claude/plugins/panelavo/.claude-plugin/plugin.json",
        "panelavo-claude/plugins/panelavo/.mcp.json",
        ...skillNames.map(
          (name) => `panelavo-claude/plugins/panelavo/skills/${name}/SKILL.md`,
        ),
      ].sort(),
    );
    const read = (name: string) =>
      JSON.parse(files.get(`panelavo-claude/${name}`)!.toString("utf8"));
    const portable = JSON.parse(
      readFileSync("plugins/panelavo/plugin.json", "utf8"),
    );
    expect(read(".claude-plugin/marketplace.json")).toMatchObject({
      name: "panelavo-local",
      owner: { name: "Mehebub Mukut" },
      plugins: [
        { name: "panelavo", source: "./plugins/panelavo", version: portable.version },
      ],
    });
    expect(read("plugins/panelavo/.claude-plugin/plugin.json")).toMatchObject({
      name: "panelavo",
      version: portable.version,
      homepage: "https://selected.panel.example/connect",
    });
    expect(read("plugins/panelavo/.mcp.json")).toEqual({
      mcpServers: {
        panelavo: {
          type: "http",
          url: "https://selected.panel.example/connect/openai/mcp",
        },
      },
    });
    expect(
      files
        .get("panelavo-claude/plugins/panelavo/skills/panelavo/SKILL.md")!
        .toString("utf8"),
    ).toContain("panelavo_report_issue");
    expect(archive.readUInt32LE(archive.length - 22)).toBe(0x06054b50);
  });
});

describe("Panelavo account plugin", () => {
  const json = (archive: Buffer, name: string) =>
    JSON.parse(storedFiles(archive).get(name)!.toString("utf8"));

  it("connects the Claude Code plugin to the Panelavo account", async () => {
    const archive = await buildPanelavoClaudePluginZip(CLOUD_PLUGIN_CONNECTION);
    const root = "panelavo-claude/plugins/panelavo";
    expect(json(archive, `${root}/.mcp.json`).mcpServers.panelavo.url).toBe(
      "https://panelavo.cloud/mcp",
    );
    expect(
      json(archive, `${root}/.claude-plugin/plugin.json`).homepage,
    ).toBe("https://panelavo.cloud");
  });

  it("keeps the account plugin's own Cloud links", async () => {
    const archive = await buildPanelavoPluginZip(CLOUD_PLUGIN_CONNECTION);
    expect(
      json(archive, "panelavo-servers/mcp.json").mcpServers.panelavo.url,
    ).toBe("https://panelavo.cloud/mcp");
    expect(
      json(archive, "panelavo-servers/plugin.json").extensions["com.openai"]
        .interface.websiteURL,
    ).toBe("https://panelavo.cloud/chatgpt");
  });
});
