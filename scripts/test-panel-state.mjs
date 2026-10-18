import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  readdir,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exportPanelState,
  inspectPanelState,
  restorePanelState,
} from "./panel-state.mjs";

const passphrase = "fixture recovery passphrase only";
async function fixture(run) {
  const base = await mkdtemp(join(tmpdir(), "panel-state-test-"));
  try {
    const source = join(base, "source"),
      target = join(base, "target");
    for (const root of [source, target]) {
      await mkdir(root);
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ version: "0.1.181" }),
      );
    }
    await mkdir(join(source, ".data"));
    await writeFile(
      join(source, ".env.local"),
      "CREDENTIALS_ENCRYPTION_KEY=fixture-key-material-32-characters\n",
    );
    await writeFile(
      join(source, ".data/site-roots.json"),
      JSON.stringify({ roots: { "example.test": "app" } }),
    );
    await writeFile(
      join(source, ".data/backup-schedules.json"),
      JSON.stringify({
        sites: {
          "example.test": { enabled: true, hour: 2, leaseToken: "old" },
        },
      }),
    );
    await writeFile(
      join(source, ".data/sessions.json"),
      '{"sessions":["must-not-return"]}',
    );
    await writeFile(
      join(source, ".data/mcp-oauth.json"),
      '{"tokens":["must-not-return"]}',
    );
    await run(source, target);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
function altered(bundle, change) {
  const envelope = JSON.parse(bundle),
    salt = Buffer.from(envelope.salt, "base64"),
    key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const payload = JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(envelope.data, "base64")),
      decipher.final(),
    ]),
  );
  change(payload);
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([
    cipher.update(JSON.stringify(payload)),
    cipher.final(),
  ]);
  return Buffer.from(
    JSON.stringify({
      ...envelope,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    }),
  );
}
test("encrypted round trip retains keys and mappings but requires fresh sign-ins and schedule review", () =>
  fixture(async (source, target) => {
    const bundle = await exportPanelState(source, passphrase);
    assert.equal(bundle.includes("fixture-key-material"), false);
    await restorePanelState(target, bundle, passphrase);
    assert.equal(
      await readFile(join(target, ".env.local"), "utf8"),
      await readFile(join(source, ".env.local"), "utf8"),
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(target, ".data/site-roots.json"))),
      { roots: { "example.test": "app" } },
    );
    const restored = JSON.parse(
      await readFile(join(target, ".data/backup-schedules.json")),
    ).sites["example.test"];
    assert.equal(restored.enabled, false);
    assert.equal(restored.hour, 2);
    assert.equal(restored.leaseToken, undefined);
    const names = await readdir(join(target, ".data"));
    assert.equal(names.includes("sessions.json"), false);
    assert.equal(names.includes("mcp-oauth.json"), false);
  }));
test("restored encrypted settings decrypt with the preserved key", () =>
  fixture(async (source, target) => {
    const key = createHash("sha256")
        .update("fixture-key-material-32-characters")
        .digest(),
      iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([
      cipher.update(JSON.stringify({ smtp: "fixture" })),
      cipher.final(),
    ]);
    await writeFile(
      join(source, ".data/notification-settings.enc"),
      JSON.stringify({
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      }),
    );
    await restorePanelState(
      target,
      await exportPanelState(source, passphrase),
      passphrase,
    );
    const value = JSON.parse(
      await readFile(join(target, ".data/notification-settings.enc")),
    );
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(value.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(value.tag, "base64"));
    assert.deepEqual(
      JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(value.data, "base64")),
          decipher.final(),
        ]),
      ),
      { smtp: "fixture" },
    );
  }));
test("wrong passphrase and corruption fail without touching target", () =>
  fixture(async (source, target) => {
    const bundle = await exportPanelState(source, passphrase);
    await assert.rejects(
      restorePanelState(target, bundle, "wrong but long passphrase"),
      /incorrect or.*damaged/,
    );
    const envelope = JSON.parse(bundle);
    envelope.data = "AAAA" + envelope.data.slice(4);
    await assert.rejects(
      restorePanelState(
        target,
        Buffer.from(JSON.stringify(envelope)),
        passphrase,
      ),
      /damaged/,
    );
    assert.deepEqual(await readdir(target), ["package.json"]);
  }));
test("incompatible release fails before writing", () =>
  fixture(async (source, target) => {
    await writeFile(join(target, "package.json"), '{"version":"0.1.180"}');
    await assert.rejects(
      restorePanelState(
        target,
        await exportPanelState(source, passphrase),
        passphrase,
      ),
      /Install Panelavo v0.1.181/,
    );
    assert.deepEqual(await readdir(target), ["package.json"]);
  }));
test("existing panel state is never overwritten", () =>
  fixture(async (source, target) => {
    await writeFile(join(target, ".env.local"), "existing");
    await assert.rejects(
      restorePanelState(
        target,
        await exportPanelState(source, passphrase),
        passphrase,
      ),
      /fresh panel root/,
    );
    assert.equal(
      await readFile(join(target, ".env.local"), "utf8"),
      "existing",
    );
  }));
test("restore rejects symlinked roots and state paths without writing outside", () =>
  fixture(async (source, target) => {
    const bundle = await exportPanelState(source, passphrase);
    const targetLink = `${target}-link`;
    await symlink(target, targetLink, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(
      restorePanelState(targetLink, bundle, passphrase),
      /real panel root directory/,
    );

    if (process.platform !== "win32") {
      const outside = `${target}-outside-env`;
      await writeFile(outside, "outside stays unchanged");
      await symlink(outside, join(target, ".env.local"), "file");
      await assert.rejects(
        restorePanelState(target, bundle, passphrase),
        /fresh panel root/,
      );
      assert.equal(await readFile(outside, "utf8"), "outside stays unchanged");
      assert.equal((await readdir(target)).includes(".data"), false);
      await rm(outside, { force: true });
    }
  }));
test("restored state is private and decrypted payload size stays bounded", () =>
  fixture(async (source, target) => {
    const bundle = await exportPanelState(source, passphrase);
    await restorePanelState(target, bundle, passphrase);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(target, ".data"))).mode & 0o777, 0o700);
      assert.equal(
        (await stat(join(target, ".env.local"))).mode & 0o777,
        0o600,
      );
    }

    const oversized = altered(bundle, (value) => {
      value.padding = "x".repeat(33 * 1024 * 1024);
    });
    assert.throws(
      () => inspectPanelState(oversized, passphrase),
      /incorrect or.*damaged/,
    );
  }));
test("authenticated but unsafe paths, missing keys and checksum mismatches fail", () =>
  fixture(async (source) => {
    const bundle = await exportPanelState(source, passphrase);
    assert.throws(
      () =>
        inspectPanelState(
          altered(bundle, (value) => {
            value.files[0].name = "../outside";
          }),
          passphrase,
        ),
      /Unsafe/,
    );
    assert.throws(
      () =>
        inspectPanelState(
          altered(bundle, (value) => {
            value.files = value.files.filter(
              (file) => file.name !== ".env.local",
            );
          }),
          passphrase,
        ),
      /keys are missing/,
    );
    assert.throws(
      () =>
        inspectPanelState(
          altered(bundle, (value) => {
            value.files[0].sha256 = "0".repeat(64);
          }),
          passphrase,
        ),
      /checksum/,
    );
    const privateFragment = "private-fragment-must-not-appear";
    assert.throws(
      () =>
        inspectPanelState(
          altered(bundle, (value) => {
            const file = value.files.find(
              (candidate) => candidate.name === ".data/site-roots.json",
            );
            const bytes = Buffer.from(`{${privateFragment}`);
            file.data = bytes.toString("base64");
            file.sha256 = createHash("sha256").update(bytes).digest("hex");
          }),
          passphrase,
        ),
      (error) =>
        /invalid settings data/.test(error.message) &&
        !error.message.includes(privateFragment),
    );
  }));
