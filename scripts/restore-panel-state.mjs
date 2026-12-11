import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { inspectPanelState, restorePanelState } from "./panel-state.mjs";

async function readRegular(path, maximumBytes, privateMode = false) {
  const entry = await lstat(path);
  if (
    !entry.isFile() ||
    entry.isSymbolicLink() ||
    entry.size > maximumBytes ||
    (privateMode && process.platform !== "win32" && entry.mode & 0o077)
  )
    throw new Error(
      privateMode
        ? "Use a private regular passphrase file (mode 600)."
        : "Use a bounded regular recovery bundle file.",
    );
  const handle = await open(
    path,
    constants.O_RDONLY |
      (process.platform === "linux" ? constants.O_NOFOLLOW : 0),
  );
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.size > maximumBytes ||
      (privateMode && process.platform !== "win32" && opened.mode & 0o077)
    )
      throw new Error(
        privateMode
          ? "Use a private regular passphrase file (mode 600)."
          : "Use a bounded regular recovery bundle file.",
      );
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

try {
  const [mode, bundlePath, passphrasePath, root] = process.argv.slice(2);
  if (
    !["check", "restore"].includes(mode) ||
    !bundlePath ||
    !passphrasePath ||
    (mode === "restore" && !root)
  )
    throw new Error(
      "Usage: node scripts/restore-panel-state.mjs check|restore BUNDLE PRIVATE_PASSPHRASE_FILE [FRESH_PANEL_ROOT]",
    );
  if (mode === "restore" && process.getuid?.() === 0)
    throw new Error("Run restore as the panel site user, not root.");
  const passphrase = (await readRegular(passphrasePath, 1024, true))
    .toString("utf8")
    .replace(/\r?\n$/, "");
  const bundle = await readRegular(bundlePath, 64 * 1024 * 1024);
  if (mode === "check") {
    const payload = inspectPanelState(bundle, passphrase);
    console.log(
      JSON.stringify({
        valid: true,
        version: payload.version,
        files: payload.files.length,
      }),
    );
  } else
    console.log(
      JSON.stringify(await restorePanelState(root, bundle, passphrase)),
    );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
