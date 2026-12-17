import { readFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { z } from "zod4";

/** One folder in plugins/panelavo/skills each; a test keeps the two in step. */
export const GUIDE_TOPICS = [
  "panelavo",
  "launch-new-website",
  "deploy-website",
  "fix-website-problem",
  "backup-and-restore",
  "report-panelavo-issue",
] as const;

const skillsRoot = () =>
  path.join(process.cwd(), "plugins", "panelavo", "skills");
let catalog: Promise<SkillCatalog | null> | undefined;

/**
 * Serves the Panelavo skills to apps that support skills over MCP. The address
 * must keep working without them, so a loading failure is only logged.
 */
export async function withPanelavoSkills(server: McpServer) {
  catalog ??= loadSkills(skillsRoot(), {
    cacheHint: { ttlMs: 60 * 60_000, cacheScope: "public" },
  }).catch((error: unknown) => {
    console.error(
      "Panelavo skills are unavailable:",
      error instanceof Error ? error.message : "unknown error",
    );
    catalog = undefined;
    return null;
  });
  (await catalog)?.attach(server);
  return server;
}

/** The same guides for apps that do not load skills. */
export function registerGuideTool(server: McpServer) {
  server.registerTool(
    "panelavo_get_guide",
    {
      title: "Read a Panelavo guide",
      description:
        "Return the step-by-step Panelavo guide for one kind of work: panelavo (basics, permissions and which tool does what), launch-new-website, deploy-website, fix-website-problem, backup-and-restore or report-panelavo-issue. Apps that load Panelavo's skills already have the same text.",
      inputSchema: z.object({ topic: z.enum(GUIDE_TOPICS) }).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ topic }) => ({
      content: [
        {
          type: "text" as const,
          text: await readFile(
            path.join(skillsRoot(), topic, "SKILL.md"),
            "utf8",
          ),
        },
      ],
    }),
  );
}
