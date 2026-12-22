import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import type { MoveInventory } from "./inventory";

const mocks = vi.hoisted(() => ({
  domain: "old.example",
  post: vi.fn(),
  inventory: vi.fn(),
  sites: [] as { id: string; domain: string }[],
  section: vi.fn(),
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: () => mocks.domain,
  getPanelKnownDomains: () => [mocks.domain],
}));
vi.mock("@/server/network/public-origin", async (original) => ({
  ...(await original<object>()),
  postPublicJson: mocks.post,
}));
vi.mock("@/server/network/system-status", () => ({
  getSystemStatus: async () => ({ ready: true }),
}));
vi.mock("@/server/security/log", () => ({
  audit: vi.fn(async () => undefined),
  auditContext: (value: unknown) => value,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    listSites: async () => mocks.sites,
    getSiteCreationOptions: async () => ({
      phpVersions: [],
      nodeVersions: ["22"],
      pythonVersions: [],
      reservedPorts: [],
    }),
    getServerStorage: async () => ({ availableBytes: 1_000_000, groups: [] }),
    getSiteSection: mocks.section,
  }),
}));
vi.mock("./inventory", async (original) => ({
  ...(await original<object>()),
  buildMoveInventory: mocks.inventory,
}));

import {
  checkIncomingMove,
  createMoveCode,
  getOutgoingMove,
  listIncomingMoves,
  receiveMoveOffer,
  removeIncomingMove,
  sendMoveOffer,
} from "./service";
import { newMoveKey, signOffer } from "./pairing";

const actor = {
  user: { id: "1", username: "root-admin", panelRole: "super-admin" },
  cloudPanel: {},
  authentication: "session",
} as unknown as PanelActor;
const inventory: MoveInventory = {
  schema: 1,
  panelVersion: "0.1.390",
  arch: "x64",
  domain: "shop.example",
  type: "nodejs",
  runtimeVersion: "22",
  siteUser: "shop",
  rootDirectory: "app",
  aliases: [],
  homeBytes: 10,
  databases: [{ name: "shop", users: ["shop"], bytes: 1, remote: false }],
  cronJobs: 0,
  extraUsers: 0,
  endpoints: 0,
  deployHooks: 0,
  backupSchedule: false,
  offsiteBackup: false,
  uptimeCheck: false,
};

const directories: Record<string, string> = {};
/** Runs as one of the two servers: each has its own data folder and address. */
async function on<T>(server: "old" | "new", work: () => Promise<T>) {
  const previous = [process.env.PANEL_DATA_DIR, mocks.domain] as const;
  process.env.PANEL_DATA_DIR = directories[server];
  mocks.domain = `${server}.example`;
  mocks.sites =
    server === "old" ? [{ id: "7", domain: "Shop.example" }] : [{ id: "1", domain: "other.example" }];
  try {
    return await work();
  } finally {
    [process.env.PANEL_DATA_DIR, mocks.domain] = previous;
    mocks.sites = [{ id: "7", domain: "Shop.example" }];
  }
}

const original = process.env.PANEL_DATA_DIR;
beforeEach(async () => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = "x".repeat(32);
  for (const server of ["old", "new"])
    directories[server] = await mkdtemp(join(tmpdir(), `panelavo-move-${server}-`));
  mocks.inventory.mockResolvedValue(inventory);
  mocks.section.mockResolvedValue({ items: [] });
  mocks.post.mockImplementation((_origin: string, _path: string, body: unknown) =>
    on("new", () => receiveMoveOffer(JSON.parse(JSON.stringify(body)))),
  );
});
afterEach(async () => {
  process.env.PANEL_DATA_DIR = original;
  delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  vi.useRealTimers();
  vi.clearAllMocks();
  for (const directory of Object.values(directories))
    await rm(directory, { recursive: true, force: true });
});

const newCode = async () =>
  (await on("new", () => createMoveCode(actor))).code as string;

describe("site move pairing", () => {
  it("pairs two servers and checks the website on the new one", async () => {
    const code = await newCode();
    const sent = await on("old", () => sendMoveOffer(actor, "shop.example", code));
    const [move] = await on("new", () => listIncomingMoves(actor));
    expect(move.code).toBeUndefined();
    expect(move.offer).toMatchObject({
      origin: "https://old.example",
      matchCode: sent?.matchCode,
      inventory: { domain: "shop.example" },
    });
    expect(sent?.matchCode).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(JSON.stringify(move)).not.toContain("privateKey");
    const check = await on("new", () => checkIncomingMove(actor, move.id));
    expect(check.findings.filter((item) => item.level === "blocker")).toEqual([]);
    const stored = await readFile(join(directories.new, "site-moves.enc"), "utf8");
    expect(stored).not.toContain("shop.example");
  });

  it("reports a database that already exists on the new server", async () => {
    mocks.section.mockResolvedValue({ items: [{ name: "shop", users: [] }] });
    const code = await newCode();
    await on("old", () => sendMoveOffer(actor, "shop.example", code));
    const [move] = await on("new", () => listIncomingMoves(actor));
    const check = await on("new", () => checkIncomingMove(actor, move.id));
    expect(check.ready).toBe(false);
  });

  it("lets the same sender update its website after a lost answer", async () => {
    const code = await newCode();
    const deliver = mocks.post.getMockImplementation()!;
    mocks.post.mockImplementationOnce(async (...args: unknown[]) => {
      await deliver(...args);
      throw new Error("socket closed");
    });
    await expect(
      on("old", () => sendMoveOffer(actor, "shop.example", code)),
    ).rejects.toThrow("did not accept");
    expect(await on("old", () => getOutgoingMove(actor, "shop.example"))).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await on("old", () => sendMoveOffer(actor, "shop.example", code))).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await on("old", () => sendMoveOffer(actor, "shop.example"))).toBeTruthy();
  });

  it("does not let anyone else replace the offered website", async () => {
    const code = await newCode();
    await on("old", () => sendMoveOffer(actor, "shop.example", code));
    const body = mocks.post.mock.calls[0][2] as { payload: string };
    const other = newMoveKey();
    const payload = JSON.stringify({
      ...JSON.parse(body.payload),
      sentAt: Date.now() + 1000,
    });
    await expect(
      on("new", () =>
        receiveMoveOffer({
          payload,
          publicKey: other.publicKey,
          signature: signOffer(payload, other.privateKey),
        }),
      ),
    ).rejects.toThrow("not valid here");
  });

  it("rejects replayed, altered, misdirected, late and removed offers", async () => {
    const code = await newCode();
    await on("old", () => sendMoveOffer(actor, "shop.example", code));
    const body = mocks.post.mock.calls[0][2] as {
      payload: string;
      publicKey: string;
      signature: string;
    };
    const refused = (value: unknown) =>
      expect(on("new", () => receiveMoveOffer(value))).rejects.toThrow(
        "not valid here",
      );
    await refused(body);
    await refused({ ...body, payload: body.payload.replace("shop", "evil") });
    const signed = (change: object) => {
      const key = newMoveKey();
      const payload = JSON.stringify({ ...JSON.parse(body.payload), ...change });
      return {
        payload,
        publicKey: key.publicKey,
        signature: signOffer(payload, key.privateKey),
      };
    };
    const [move] = await on("new", () => listIncomingMoves(actor));
    await on("new", () => removeIncomingMove(actor, move.id));
    await refused(signed({ sentAt: Date.now() }));
    const second = await on("new", () => createMoveCode(actor));
    await refused(signed({ pairingId: second.id, target: "https://elsewhere.example" }));
    await refused(signed({ pairingId: second.id, sentAt: Date.now() - 11 * 60_000 }));
    // The same offer without those faults is accepted.
    await on("new", () =>
      receiveMoveOffer(signed({ pairingId: second.id, sentAt: Date.now() })),
    );
  });

  it("expires an unused code after a day", async () => {
    const code = await newCode();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
    expect(await on("new", () => listIncomingMoves(actor))).toEqual([]);
    await expect(
      on("old", () => sendMoveOffer(actor, "shop.example", code)),
    ).rejects.toThrow("did not accept");
  });

  it("refuses codes from this server, malformed codes and other callers", async () => {
    const own = (await on("old", () => createMoveCode(actor))).code as string;
    await expect(
      on("old", () => sendMoveOffer(actor, "shop.example", own)),
    ).rejects.toThrow("same server");
    await expect(
      on("old", () => sendMoveOffer(actor, "shop.example", "nonsense")),
    ).rejects.toThrow("not a valid move code");
    for (const other of [
      { ...actor, authentication: "mcp" },
      { ...actor, user: { ...actor.user, panelRole: "manager" } },
    ] as PanelActor[]) {
      await expect(on("new", () => createMoveCode(other))).rejects.toThrow("Super Admin");
      await expect(on("new", () => listIncomingMoves(other))).rejects.toThrow("Super Admin");
      await expect(
        on("old", () => sendMoveOffer(other, "shop.example", own)),
      ).rejects.toThrow("Super Admin");
    }
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
