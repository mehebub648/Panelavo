import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const sharp = createRequire(require.resolve("next/package.json"))("sharp");
const original = await readFile("plugins/panelavo/assets/icon.svg", "utf8");

for (const { root, color, name, subtitle } of [
  { root: "public", color: "#17689f", name: "panelavo", subtitle: "Your servers. Your control." },
  { root: "apps/registry/public", color: "#168447", name: "panelavo.cloud", subtitle: "Your servers. One clear view." },
]) {
  const directory = join(root, "branding");
  await mkdir(directory, { recursive: true });
  const icon = original.replaceAll("#4f46e5", color).trim();
  await writeFile(join(directory, "favicon.svg"), icon + "\n");
  const source = Buffer.from(icon);
  for (const [file, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
    await sharp(source, { density: 384 }).resize(size, size).png().toFile(join(directory, file));
  }
  const sizes = [16, 32, 48];
  const frames = await Promise.all(sizes.map(size => sharp(source, { density: 384 }).resize(size, size).png().toBuffer()));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  for (let i = 0; i < frames.length; i++) {
    const position = 6 + i * 16;
    header[position] = header[position + 1] = sizes[i];
    header.writeUInt16LE(1, position + 4);
    header.writeUInt16LE(32, position + 6);
    header.writeUInt32LE(frames[i].length, position + 8);
    header.writeUInt32LE(offset, position + 12);
    offset += frames[i].length;
  }
  const favicon = Buffer.concat([header, ...frames]);
  await writeFile(join(directory, "favicon.ico"), favicon);
  if (root === "public") await writeFile(join(root, "favicon.ico"), favicon);

  const mark = icon.replace(/<svg[^>]*>/, '<svg x="855" y="222" width="190" height="190" viewBox="0 0 128 128">');
  const preview = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
    <defs><radialGradient id="glow"><stop stop-color="${color}" stop-opacity=".55"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient></defs>
    <rect width="1200" height="630" fill="#0b1b28"/>
    <circle cx="970" cy="310" r="420" fill="url(#glow)"/>
    <g fill="none" stroke="#ffffff" stroke-opacity=".09"><circle cx="950" cy="317" r="157"/><circle cx="950" cy="317" r="226"/><circle cx="950" cy="317" r="295"/></g>
    <path d="M80 105h48" stroke="${color}" stroke-width="7" stroke-linecap="round"/>
    <g font-family="Segoe UI, Arial, sans-serif" fill="white">
      <text x="76" y="250" font-size="76" font-weight="700" letter-spacing="-3">${name}</text>
      <text x="80" y="329" font-size="31" fill="#d0e0eb">${subtitle}</text>
      <text x="80" y="518" font-size="20" fill="#92a9b9" letter-spacing="1">SERVER &amp; WEBSITE MANAGEMENT</text>
    </g>
    ${mark}
  </svg>`;
  await sharp(Buffer.from(preview)).png().toFile(join(directory, "social-preview.png"));
}
