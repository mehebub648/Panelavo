import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { redeemCloudPasswordReset } from "./password-reset";

const code = "a".repeat(64);
const file = () => join(process.env.PANEL_DATA_DIR!, "cloud-password-reset.json");
const write = (values: Record<string, unknown> = {}) =>
  writeFile(file(), JSON.stringify({ username: "owner", codeHash: createHash("sha256").update(code).digest("hex"), expiresAt: Date.now() + 60_000, ...values }));

describe("Cloud password reset codes", () => {
  beforeEach(async () => {
    await write();
  });

  it("redeems the printed code once, for its username", async () => {
    expect(await redeemCloudPasswordReset("other", code)).toBe(false);
    expect(await redeemCloudPasswordReset("owner", "b".repeat(64))).toBe(false);
    expect(existsSync(file()), "a wrong guess keeps the request").toBe(true);
    expect(await redeemCloudPasswordReset("owner", code)).toBe(true);
    expect(await redeemCloudPasswordReset("owner", code)).toBe(false);
    expect(existsSync(file())).toBe(false);
    expect((await readdir(process.env.PANEL_DATA_DIR!)).filter((name) => name.endsWith(".claim"))).toEqual([]);
  });

  it("refuses expired codes and malformed input", async () => {
    expect(await redeemCloudPasswordReset("owner", code, Date.now() + 120_000)).toBe(false);
    expect(existsSync(file()), "an expired request is removed").toBe(false);
    await write();
    expect(await redeemCloudPasswordReset("owner", code.toUpperCase())).toBe(false);
    expect(await redeemCloudPasswordReset(undefined, code)).toBe(false);
    expect(await redeemCloudPasswordReset("owner", code)).toBe(true);
  });

  // rename(2) is atomic on Linux, where the panel runs; Windows reports both renames as done.
  it.skipIf(process.platform === "win32")("lets only one of two simultaneous calls succeed", async () => {
    const results = await Promise.all([redeemCloudPasswordReset("owner", code), redeemCloudPasswordReset("owner", code)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
