import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const manifest = JSON.parse(
  await readFile("plugins/panelavo/plugin.json", "utf8"),
);
const output = resolve(
  process.argv[2] || `panelavo-public-v${manifest.version}.zip`,
);
const source = await readFile("src/server/plugin/package.ts", "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  },
}).outputText;
const { buildPanelavoPluginZip } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`
);
await writeFile(
  output,
  await buildPanelavoPluginZip({
    origin: "https://connect.panelavo.cloud",
    resource: "https://connect.panelavo.cloud/connect/openai/mcp",
    packageName: "panelavo-cloud",
  }),
);
console.log(`Public Panelavo v${manifest.version}: ${output}`);
