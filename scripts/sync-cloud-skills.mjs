// Copies the plugin's skills into the Cloud app, which is deployed on its own.
import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../plugins/panelavo/skills", import.meta.url));
const to = fileURLToPath(new URL("../apps/registry/skills", import.meta.url));
await rm(to, { recursive: true, force: true });
await cp(from, to, { recursive: true });
console.log("Copied the Panelavo skills to apps/registry/skills.");
