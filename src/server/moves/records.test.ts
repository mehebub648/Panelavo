import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  exportOffsiteDestination,
  importOffsiteDestination,
} from "@/server/backups/offsite";
import { getBackupSchedule, saveBackupSchedule } from "@/server/backups/schedule";
import { getDeployHooks } from "@/server/deploy/hooks";
import {
  getStoredDeploymentSettings,
  setStoredDeploymentSettings,
} from "@/server/deploy/settings-store";
import { getUptime, saveUptime } from "@/server/monitoring/store";
import {
  getUptimeHistory,
  recordUptimeChecks,
} from "@/server/monitoring/uptime-history";
import { getSiteLabel, setSiteLabel } from "@/server/sites/site-labels";
import {
  getAllSiteMeta,
  getSiteMeta,
  setSiteMeta,
} from "@/server/sites/site-meta";
import {
  getSiteRootOverride,
  setSiteRootOverride,
} from "@/server/sites/site-root-overlay";
import {
  exportMoveRecords,
  importMoveRecords,
  pauseWebsiteWork,
  resumeWebsiteWork,
  type ImportedWebsite,
} from "./records";
import { releaseWebsites } from "./release";
import { moveStore } from "./store";

const OLD = "site-20004.203.0.114.10.sslip.io";
const NEW = "site-20009.198.52.100.20.sslip.io";
const destination = {
  endpoint: "https://s3.example.com",
  region: "auto",
  bucket: "backups",
  prefix: "panel",
  accessKeyId: "key-id",
  secretAccessKey: "very-secret",
  forcePathStyle: true,
  enabled: true,
};
const schedule = {
  enabled: true,
  frequency: "daily" as const,
  hour: 3,
  retention: 5,
};
const target = {
  serverIp: "198.52.100.20",
  baseDomain: "sslip.io",
  usedPorts: [],
  panelUsers: ["anna"],
};
const website: ImportedWebsite = {
  oldDomain: OLD,
  domain: NEW,
  number: 20009,
  category: "business",
  siteId: "41",
  ports: [[20004, 20009]],
};

const original = process.env.PANEL_DATA_DIR;
const directories: string[] = [];
async function newServer() {
  directories.push(await mkdtemp(join(tmpdir(), "panelavo-records-")));
  process.env.PANEL_DATA_DIR = directories.at(-1);
}
beforeEach(async () => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = "x".repeat(32);
  await newServer();
});
afterEach(async () => {
  process.env.PANEL_DATA_DIR = original;
  delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

it("takes every panel record of a website to another server", async () => {
  await setSiteMeta(OLD, {
    id: 20004,
    category: "business",
    aliases: ["shop.example", "www.shop.example"],
    block: "none",
    wwwCanonical: { "shop.example": "www" },
  });
  await setSiteMeta("site-20005.203.0.114.10.sslip.io", {
    id: 20005,
    category: "business",
    aliases: ["api.shop.example"],
    block: "none",
    parent: OLD,
    serviceName: "api",
    targetPort: 30100,
    pending: true,
  });
  await setSiteRootOverride(OLD, "app");
  await setSiteLabel(OLD, "7", "Shop");
  await setStoredDeploymentSettings(OLD, {
    branch: "main",
    healthPath: "/health",
    automationEnabled: true,
    siteId: "7",
  });
  await saveBackupSchedule(OLD, schedule);
  await importOffsiteDestination(OLD, destination, OLD);
  await saveUptime(OLD, { enabled: true, intervalMinutes: 5 });
  await recordUptimeChecks([
    { domain: OLD, at: Date.now(), up: true, ms: 120 },
  ]);
  const bundle = JSON.parse(
    JSON.stringify(await exportMoveRecords(OLD, "7", ["anna", "bert"])),
  );

  await newServer();
  const result = await importMoveRecords(bundle, [website], target);
  expect(result.problems).toEqual([]);
  expect(result.again.join("\n")).toContain(OLD);
  expect(result.again.join("\n")).toContain("anna");
  expect(result.again.join("\n")).not.toContain("bert");

  expect(await getSiteMeta(NEW)).toEqual({
    id: 20009,
    category: "business",
    aliases: ["shop.example", "www.shop.example", OLD],
    block: "none",
    wwwCanonical: { "shop.example": "www" },
  });
  const pending = Object.entries(await getAllSiteMeta()).find(
    ([, meta]) => meta.pending,
  );
  expect(pending?.[0]).toContain("198.52.100.20");
  expect(pending?.[1]).toMatchObject({
    parent: NEW,
    serviceName: "api",
    targetPort: 30100,
    aliases: ["api.shop.example"],
  });
  // After going back and moving again, its reserved endpoint is reused. Root
  // hands an empty object over as an empty list.
  bundle.websites[0].meta.wwwCanonical = [];
  expect((await importMoveRecords(bundle, [website], target)).problems).toEqual([]);
  expect(
    Object.values(await getAllSiteMeta()).filter((meta) => meta.pending),
  ).toHaveLength(1);
  expect(await getSiteMeta(NEW)).not.toHaveProperty("wwwCanonical");
  await moveStore.mutate((state) => {
    state.incoming = [{ id: "m", imported: true, websites: [website] } as never];
  });
  expect(await getSiteRootOverride(NEW)).toBe("app");
  expect(await getSiteLabel(NEW, "41")).toBe("Shop");
  expect(await getStoredDeploymentSettings(NEW, "41")).toMatchObject({
    branch: "main",
    automationEnabled: true,
  });
  expect(await getBackupSchedule(NEW)).toMatchObject(schedule);
  // Its earlier copies stay under the old address in the bucket.
  expect(await exportOffsiteDestination(NEW)).toEqual({
    ...destination,
    folder: OLD,
  });
  expect((await getUptime(NEW)).config.enabled).toBe(true);
  expect((await getUptimeHistory(NEW))?.hours).toHaveLength(1);

  await releaseWebsites((await moveStore.load()).incoming[0]);
  expect(await getAllSiteMeta()).toEqual({});
});

it("keeps a changed record out and names it, and takes the rest", async () => {
  const { problems } = await importMoveRecords(
    {
      version: 1,
      websites: [
        {
          domain: OLD,
          meta: { id: 20004, category: "business", aliases: [], block: "none" },
          root: "../../../etc",
          label: "Shop",
          hooks: [{ command: "rm -rf /" }],
          schedule: { ...schedule, hour: 99 },
          offsite: { ...destination, folder: "../other" },
        },
        { domain: "stranger.example", root: "app", meta: { pending: true } },
      ],
    },
    [website],
    target,
  );
  expect(problems.filter((line) => line.startsWith(OLD))).toHaveLength(4);
  expect(await getSiteLabel(NEW, "41")).toBe("Shop");
  expect(await getSiteRootOverride(NEW)).toBeUndefined();
  expect(await getDeployHooks(NEW)).toEqual([]);
  expect(await exportOffsiteDestination(NEW)).toBeFalsy();
  expect(Object.keys(await getAllSiteMeta())).toEqual([NEW]);

  const broken = await importMoveRecords("nonsense", [website], target);
  expect(broken.problems).toHaveLength(1);
});

it("turns scheduled work off and only what was on back on", async () => {
  await saveBackupSchedule("a.example", schedule);
  expect(await pauseWebsiteWork("a.example")).toEqual({ backups: true });
  expect((await getBackupSchedule("a.example")).enabled).toBe(false);
  // A second pause must not forget what the first one turned off.
  expect(await pauseWebsiteWork("a.example")).toEqual({});
  await resumeWebsiteWork("a.example", { backups: true });
  expect(await getBackupSchedule("a.example")).toMatchObject(schedule);
  expect((await getUptime("a.example")).config.enabled).toBe(false);
});
