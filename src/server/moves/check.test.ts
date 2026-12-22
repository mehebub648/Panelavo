import { describe, expect, it } from "vitest";
import { checkMove, type MoveTarget } from "./check";
import type { MoveInventory } from "./inventory";

const site: MoveInventory = {
  schema: 1,
  panelVersion: "0.1.390",
  arch: "x64",
  domain: "site-21000.192.0.2.1.example.test",
  type: "nodejs",
  runtimeVersion: "22",
  siteUser: "site-21000",
  rootDirectory: "app",
  appPort: 21000,
  siteId: 21000,
  aliases: ["shop.example"],
  homeBytes: 1000,
  databases: [{ name: "shop", users: ["shop-user"], bytes: 100, remote: false }],
  cronJobs: 1,
  extraUsers: 0,
  endpoints: 0,
  deployHooks: 0,
  backupSchedule: false,
  offsiteBackup: false,
  uptimeCheck: false,
};
const target: MoveTarget = {
  origin: "https://new.example",
  arch: "x64",
  addressesReady: true,
  phpVersions: ["8.3"],
  nodeVersions: ["22"],
  pythonVersions: ["3.12"],
  reservedPorts: [],
  domains: [],
  siteIds: [],
  systemUsers: ["root"],
  databaseNames: [],
  databaseUsers: [],
  dockerInstalled: true,
  availableBytes: 1_000_000,
};
const run = (
  source: Partial<MoveInventory> = {},
  here: Partial<MoveTarget> = {},
  origin = "https://old.example",
) => checkMove({ ...site, ...source }, origin, { ...target, ...here });
const titles = (
  result: ReturnType<typeof run>,
  level: "blocker" | "warning" | "info",
) =>
  result.findings
    .filter((finding) => finding.level === level)
    .map((finding) => finding.title);

describe("checkMove", () => {
  it("accepts a website that fits", () => {
    const result = run();
    expect(result.ready).toBe(true);
    expect(titles(result, "blocker")).toEqual([]);
    expect(titles(result, "warning")).toEqual([]);
    expect(result.requiredBytes).toBe(1200);
  });

  it.each([
    ["Same server", {}, {}, "https://new.example"],
    ["Website addresses are not ready", {}, { addressesReady: false }],
    ["Domain already used here", {}, { domains: ["shop.example"] }],
    ["Project endpoints", { endpoints: 1 }, {}],
    ["Node.js 18 is not available", { runtimeVersion: "18" }, {}],
    ["Not enough disk space", {}, { availableBytes: 1199 }],
    ["Database name already used here", {}, { databaseNames: ["shop"] }],
    ["Database user already used here", {}, { databaseUsers: ["shop-user"] }],
  ] as [string, Partial<MoveInventory>, Partial<MoveTarget>, string?][])(
    "blocks: %s",
    (title, source, here, origin) => {
      const result = run(source, here, origin);
      expect(result.ready).toBe(false);
      expect(titles(result, "blocker")).toEqual([title]);
    },
  );

  it("warns, and never claims a pass, about what it could not read", () => {
    const result = run(
      { homeBytes: undefined },
      {
        availableBytes: null,
        systemUsers: null,
        databaseNames: null,
        databaseUsers: null,
      },
    );
    expect(titles(result, "warning")).toEqual([
      "Free space unknown",
      "Size not fully known",
      "Database names not checked",
      "Site user not checked",
    ]);
    expect(result.requiredBytes).toBeNull();
  });

  it("explains changed users and ports", () => {
    expect(
      titles(
        run({}, { systemUsers: ["site-21000"], reservedPorts: [21000] }),
        "warning",
      ),
    ).toEqual(["The site user will change", "The app port will change"]);
  });

  it("checks Docker readiness, ownership and processor type", () => {
    const docker = {
      ready: true,
      project: "existing",
      legacyRootful: false,
      socketAccess: false,
    } as const;
    const base = { type: "docker", runtimeVersion: undefined } as const;
    expect(run({ ...base, docker }).ready).toBe(true);
    expect(
      titles(run({ ...base, docker }, { arch: "arm64" }), "blocker"),
    ).toEqual(["Different processor type"]);
    expect(
      titles(run({ ...base, docker }, { dockerInstalled: false }), "blocker"),
    ).toEqual(["Docker is not installed"]);
    expect(
      titles(
        run({ ...base, docker: { ...docker, legacyRootful: true } }),
        "blocker",
      ),
    ).toEqual(["Containers run in the shared Docker service"]);
    expect(
      titles(run({ ...base, docker: { ...docker, ready: false } }), "blocker"),
    ).toEqual(["Docker is not ready on the old server"]);
  });
});
