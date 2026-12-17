import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { GUIDE_TOPICS, registerGuideTool, withPanelavoSkills } from "./skills.mjs";

const copy = fileURLToPath(new URL("./skills", import.meta.url));
const source = fileURLToPath(new URL("../../plugins/panelavo/skills", import.meta.url));
const read = (root, name) => readFileSync(join(root, name, "SKILL.md"), "utf8");

test("the Cloud copy matches the plugin's skills", { skip: !existsSync(source) }, () => {
  assert.deepEqual(readdirSync(copy).sort(), readdirSync(source).sort(), "run node scripts/sync-cloud-skills.mjs");
  for (const name of GUIDE_TOPICS) assert.equal(read(copy, name).replaceAll("\r\n", "\n"), read(source, name).replaceAll("\r\n", "\n"), `${name}: run node scripts/sync-cloud-skills.mjs`);
});

test("skills come with the connection and through the guide tool", async () => {
  const server = new McpServer({ name: "test", version: "1" });
  registerGuideTool(server);
  await withPanelavoSkills(server);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  assert.match(JSON.stringify(client.getServerCapabilities()), /io\.modelcontextprotocol\/skills/);
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((row) => row.uri).sort(), GUIDE_TOPICS.map((name) => `skill://${name}/SKILL.md`).sort());
  for (const topic of GUIDE_TOPICS) {
    const guide = await client.callTool({ name: "panelavo_get_guide", arguments: { topic } });
    assert.equal(guide.content[0].text, read(copy, topic));
  }
  await client.close();
});
