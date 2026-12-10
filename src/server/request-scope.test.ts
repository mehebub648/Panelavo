import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clearScopedReads,
  scopedRead,
  withRequestScope,
} from "./request-scope";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

function routeFiles(directory: string, found: string[] = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) routeFiles(path, found);
    else if (entry.name === "route.ts") found.push(path);
  }
  return found;
}

describe("request scope", () => {
  it("shares a read within one scope but not across scopes", async () => {
    let loads = 0;
    const load = async () => ++loads;
    const run = withRequestScope(async () => [
      await scopedRead("key", load),
      await scopedRead("key", load),
    ]);
    expect(await run()).toEqual([1, 1]);
    expect(await run()).toEqual([2, 2]);
  });

  it("does not memoize outside a scope", async () => {
    let loads = 0;
    await scopedRead("key", async () => ++loads);
    await scopedRead("key", async () => ++loads);
    expect(loads).toBe(2);
  });

  it("retries a failed read and reloads after clearing", async () => {
    let loads = 0;
    await withRequestScope(async () => {
      await expect(
        scopedRead("key", async () => {
          loads++;
          throw new Error("offline");
        }),
      ).rejects.toThrow("offline");
      expect(await scopedRead("key", async () => ++loads)).toBe(2);
      clearScopedReads();
      expect(await scopedRead("key", async () => ++loads)).toBe(3);
    })();
  });

  it("wraps every exported route handler", () => {
    const root = join(process.cwd(), "src", "app");
    const unwrapped: string[] = [];
    for (const file of routeFiles(root)) {
      const text = readFileSync(file, "utf8");
      for (const method of METHODS) {
        const exported = new RegExp(
          `export\\s+(async\\s+)?function\\s+${method}\\b|export\\s*\\{[^}]*\\bas\\s+${method}\\b|export\\s+const\\s+${method}\\s*=`,
        ).test(text);
        const wrapped = new RegExp(
          `export\\s+const\\s+${method}\\s*=\\s*withRequestScope\\(`,
        ).test(text);
        if (exported && !wrapped)
          unwrapped.push(`${relative(root, file)} ${method}`);
      }
    }
    expect(unwrapped).toEqual([]);
  });
});
