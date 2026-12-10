import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "panelavo-cf-store-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", "k".repeat(40));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: true, result: [] }))));
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("Cloudflare credential store", () => {
  it("keeps every credential when several are added concurrently", async () => {
    const store = await import("./store");
    await Promise.all(
      ["a", "b", "c", "d"].map((label) => store.addCredential("user-1", label, `token-${label}`)),
    );
    const labels = (await store.listCredentials("user-1")).map((item) => item.label).sort();
    expect(labels).toEqual(["a", "b", "c", "d"]);
  });

  it("does not lose an addition that races a deletion", async () => {
    const store = await import("./store");
    const first = await store.addCredential("user-1", "first", "token-1");
    await Promise.all([
      store.deleteCredential("user-1", first.id),
      store.addCredential("user-1", "second", "token-2"),
    ]);
    expect((await store.listCredentials("user-1")).map((item) => item.label)).toEqual(["second"]);
  });
});
