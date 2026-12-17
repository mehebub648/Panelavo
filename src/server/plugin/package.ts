import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const packageFiles = [
  "plugin.json",
  "mcp.json",
  "assets/icon.png",
  "assets/icon-dark.png",
];

/**
 * The Panelavo account (Panelavo Cloud). Plugins connect there by default and
 * reach every server on the account that the user lets AI apps use.
 */
export const CLOUD_PLUGIN_CONNECTION = {
  origin: "https://panelavo.cloud",
  resource: "https://panelavo.cloud/mcp",
} as const;

const isCloud = (origin: string) => origin === CLOUD_PLUGIN_CONNECTION.origin;

/** Every skill folder, so a new skill needs no packaging change. */
async function skillFiles(source: string) {
  const entries = await readdir(path.join(source, "skills"), {
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `skills/${entry.name}/SKILL.md`)
    .sort();
}

function crc32(input: Buffer) {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipEntry(
  name: string,
  data: Buffer,
  offset: number,
  packageName: string,
) {
  const fileName = Buffer.from(`${packageName}/${name}`, "utf8");
  const checksum = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fileName.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  central.writeUInt32LE(offset, 42);

  return {
    local: Buffer.concat([local, fileName, data]),
    central: Buffer.concat([central, fileName]),
  };
}

export async function buildPanelavoPluginZip(connection: {
  origin: string;
  resource: string;
  packageName?: string;
}) {
  const packageName = connection.packageName ?? "panelavo-servers";
  if (
    packageName.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(packageName)
  )
    throw new Error(
      "The plugin package name must be a contained kebab-case name.",
    );
  const source = path.join(process.cwd(), "plugins", "panelavo");
  const files = await Promise.all(
    [...packageFiles, ...(await skillFiles(source))].map(async (name) => {
      let data = await readFile(path.join(source, ...name.split("/")));
      if (name === "mcp.json") {
        const config = JSON.parse(data.toString("utf8")) as {
          mcpServers: { panelavo: { url: string } };
        };
        config.mcpServers.panelavo.url = connection.resource;
        data = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
      } else if (name === "plugin.json" && isCloud(connection.origin)) {
        // The source manifest already links to Panelavo Cloud's pages.
        if (packageName !== "panelavo-servers") {
          const manifest = JSON.parse(data.toString("utf8")) as {
            name: string;
          };
          manifest.name = packageName;
          data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
        }
      } else if (name === "plugin.json") {
        const manifest = JSON.parse(data.toString("utf8")) as {
          name: string;
          homepage: string;
          extensions: {
            "com.openai": {
              interface: Record<string, unknown>;
            };
          };
        };
        const base = `${connection.origin}/connect`;
        manifest.name = packageName;
        manifest.homepage = base;
        Object.assign(manifest.extensions["com.openai"].interface, {
          websiteURL: base,
          supportURL: `${base}/support`,
          privacyPolicyURL: `${base}/privacy`,
          termsOfServiceURL: `${base}/terms`,
        });
        data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
      }
      return { name, data };
    }),
  );

  return storedZip(files, packageName);
}

function storedZip(
  files: { name: string; data: Buffer }[],
  packageName: string,
) {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const entry = zipEntry(file.name, file.data, offset, packageName);
    localParts.push(entry.local);
    centralParts.push(entry.central);
    offset += entry.local.length;
  }

  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, end]);
}

const CLAUDE_PACKAGE = "panelavo-claude";
const CLAUDE_MARKETPLACE = "panelavo-local";
const CLAUDE_PLUGIN = "panelavo";

/**
 * Claude Code plugin: a one-plugin local marketplace that reuses the portable
 * plugin's metadata and skills, and points at the Panelavo account (or, on
 * request, this panel's hosted OAuth gateway).
 * Claude Code registers itself through dynamic client registration; the archive
 * carries no credentials.
 */
export async function buildPanelavoClaudePluginZip(connection: {
  origin: string;
  resource: string;
}) {
  const source = path.join(process.cwd(), "plugins", "panelavo");
  const portable = JSON.parse(
    await readFile(path.join(source, "plugin.json"), "utf8"),
  ) as {
    version: string;
    description: string;
    author: { name: string };
    repository?: string;
    keywords?: string[];
  };
  const skills = await Promise.all(
    (await skillFiles(source)).map(async (name) => ({
      name,
      data: await readFile(path.join(source, ...name.split("/"))),
    })),
  );
  const homepage = isCloud(connection.origin)
    ? connection.origin
    : `${connection.origin}/connect`;
  const pluginRoot = `plugins/${CLAUDE_PLUGIN}`;
  const jsonFile = (name: string, value: unknown) => ({
    name,
    data: Buffer.from(`${JSON.stringify(value, null, 2)}\n`),
  });
  return storedZip(
    [
      jsonFile(".claude-plugin/marketplace.json", {
        name: CLAUDE_MARKETPLACE,
        owner: { name: portable.author.name },
        plugins: [
          {
            name: CLAUDE_PLUGIN,
            source: `./${pluginRoot}`,
            description: portable.description,
            version: portable.version,
          },
        ],
      }),
      jsonFile(`${pluginRoot}/.claude-plugin/plugin.json`, {
        name: CLAUDE_PLUGIN,
        version: portable.version,
        description: portable.description,
        author: portable.author,
        homepage,
        ...(portable.repository ? { repository: portable.repository } : {}),
        ...(portable.keywords ? { keywords: portable.keywords } : {}),
      }),
      jsonFile(`${pluginRoot}/.mcp.json`, {
        mcpServers: { panelavo: { type: "http", url: connection.resource } },
      }),
      ...skills.map((skill) => ({
        name: `${pluginRoot}/${skill.name}`,
        data: skill.data,
      })),
    ],
    CLAUDE_PACKAGE,
  );
}
