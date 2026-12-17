import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { z } from "zod";

// apps/registry/skills is a copy of plugins/panelavo/skills, because the Cloud
// is deployed from this folder alone. Edit the plugin's files, then run
// `node scripts/sync-cloud-skills.mjs`; skills.test.mjs fails if they differ.
const root = fileURLToPath(new URL("./skills", import.meta.url));
export const GUIDE_TOPICS = ["panelavo", "launch-new-website", "deploy-website", "fix-website-problem", "backup-and-restore", "report-panelavo-issue"];
let catalog;

// Apps that support skills over MCP get them with the connection. The address
// must keep working without them, so a loading failure is only logged.
export async function withPanelavoSkills(server) {
  catalog ??= loadSkills(root, { cacheHint: { ttlMs: 60 * 60_000, cacheScope: "public" } }).catch((error) => {
    console.error("Panelavo skills are unavailable:", error.message);
    catalog = undefined;
    return null;
  });
  (await catalog)?.attach(server);
  return server;
}

// The same guides for apps that do not load skills.
export function registerGuideTool(server) {
  server.registerTool("panelavo_get_guide", {
    title: "Read a Panelavo guide",
    description: "Return the step-by-step Panelavo guide for one kind of work: panelavo (basics, permissions and which tool does what), launch-new-website, deploy-website, fix-website-problem, backup-and-restore or report-panelavo-issue. Apps that load Panelavo's skills already have the same text.",
    inputSchema: z.object({ topic: z.enum(GUIDE_TOPICS) }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ topic }) => ({ content: [{ type: "text", text: await readFile(join(root, topic, "SKILL.md"), "utf8") }] }));
}
