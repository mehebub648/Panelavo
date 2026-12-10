import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptedJsonStore } from "./encrypted-json-store";

describe("encryptedJsonStore", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-encrypted-store-"));
    process.env.PANEL_DATA_DIR = directory;
    process.env.CREDENTIALS_ENCRYPTION_KEY = "x".repeat(32);
  });

  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    await rm(directory, { recursive: true, force: true });
  });

  it("round-trips without writing plaintext", async () => {
    const store = encryptedJsonStore("secret.enc", () => ({ token: "" }));
    await store.save({ token: "never-plaintext" });
    expect(await store.load()).toEqual({ token: "never-plaintext" });
    expect(await readFile(join(directory, "secret.enc"), "utf8")).not.toContain(
      "never-plaintext",
    );
  });

  it("serializes concurrent mutations without losing updates", async () => {
    const store = encryptedJsonStore<{ items: string[] }>("list.enc", () => ({
      items: [],
    }));
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.mutate((value) => {
          value.items.push(`item-${index}`);
        }),
      ),
    );
    expect((await store.load()).items).toHaveLength(10);
  });

  it("does not write when a mutation throws", async () => {
    const store = encryptedJsonStore("guarded.enc", () => ({ count: 1 }));
    await store.save({ count: 1 });
    await expect(
      store.mutate((value) => {
        value.count = 99;
        throw new Error("rejected");
      }),
    ).rejects.toThrow("rejected");
    expect(await store.load()).toEqual({ count: 1 });
  });

  it("does not rewrite the file when a mutation changes nothing", async () => {
    const store = encryptedJsonStore("steady.enc", () => ({ count: 0 }));
    await store.save({ count: 2 });
    const path = join(directory, "steady.enc");
    const before = await readFile(path, "utf8");
    const identity = await stat(path, { bigint: true });
    expect(await store.mutate((value) => value.count)).toBe(2);
    expect(await readFile(path, "utf8")).toBe(before);
    expect((await stat(path, { bigint: true })).ino).toBe(identity.ino);
  });

  it("serializes separate store copies of one file", async () => {
    const first = encryptedJsonStore<{ items: number[] }>("shared.enc", () => ({
      items: [],
    }));
    const second = encryptedJsonStore<{ items: number[] }>(
      "shared.enc",
      () => ({ items: [] }),
    );
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 ? first : second).mutate(async (value) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          value.items.push(index);
        }),
      ),
    );
    expect((await first.load()).items).toHaveLength(10);
  });
});
