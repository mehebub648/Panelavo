import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  moves: { incoming: [] as unknown[], outgoing: [] as unknown[] },
  records: undefined as unknown,
  update: vi.fn<(operation: Record<string, unknown>) => Promise<void>>(
    async () => undefined,
  ),
  notify: vi.fn(async () => undefined),
}));
vi.mock("@/server/cloudpanel/live-client", () => ({
  listRootMoves: async () => mocks.moves,
  readMovedPanelRecords: async () => mocks.records,
  updateRootMove: mocks.update,
}));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: mocks.notify,
}));
vi.mock("@/server/network/system-status", () => ({
  getSystemStatus: async () => ({
    ready: true,
    serverIp: "198.52.100.20",
    baseDomain: "sslip.io",
  }),
}));

import { getBackupSchedule, saveBackupSchedule } from "@/server/backups/schedule";
import { getSiteMeta, setSiteMeta } from "@/server/sites/site-meta";
import { exportMoveRecords } from "./records";
import { tendSiteMoves } from "./scheduler";
import { moveStore, type StoredIncomingMove, type StoredOutgoingMove } from "./store";

const ID = "7f0c0a3e-3f6e-4a57-9d5c-0a4d6a1f2b11";
const schedule = {
  enabled: true,
  frequency: "daily" as const,
  hour: 3,
  retention: 5,
};
const operations = () => mocks.update.mock.calls.map(([input]) => input.operation);

const original = process.env.PANEL_DATA_DIR;
let directory: string;
beforeEach(async () => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = "x".repeat(32);
  directory = await mkdtemp(join(tmpdir(), "panelavo-tend-"));
  process.env.PANEL_DATA_DIR = directory;
  mocks.moves = { incoming: [], outgoing: [] };
});
afterEach(async () => {
  process.env.PANEL_DATA_DIR = original;
  delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  vi.clearAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const receive = (item: Partial<StoredIncomingMove> = {}) =>
  moveStore.mutate((state) => {
    state.incoming = [
      {
        id: ID,
        websites: [
          { oldDomain: "shop.example", domain: "shop.example", number: 20004, category: "business" },
        ],
        ...item,
      } as StoredIncomingMove,
    ];
  });
const incoming = (change: object) => {
  mocks.moves.incoming = [
    {
      id: ID,
      state: "moved",
      busy: false,
      error: null,
      offline: 31,
      imported: false,
      panelReady: false,
      summary: { panelUsers: [] },
      websites: [
        { oldDomain: "shop.example", domain: "shop.example", siteId: "41", ports: [] },
      ],
      ...change,
    },
  ];
};

it("saves the old panel's records once and turns them off after going back", async () => {
  await setSiteMeta("shop.example", {
    id: 20004,
    category: "business",
    aliases: ["www.shop.example"],
    block: "none",
  });
  await saveBackupSchedule("shop.example", schedule);
  mocks.records = await exportMoveRecords("shop.example", "7");
  await saveBackupSchedule("shop.example", { ...schedule, enabled: false });
  await receive();

  incoming({ panelReady: true });
  await tendSiteMoves();
  expect(mocks.update).toHaveBeenCalledWith(
    expect.objectContaining({ operation: "panel-imported", id: ID, problems: [] }),
  );
  expect((await getBackupSchedule("shop.example")).enabled).toBe(true);
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "site-moves.moved",
      message: expect.stringContaining("31 seconds"),
    }),
  );
  incoming({ imported: true });
  await tendSiteMoves();
  expect(operations()).toEqual(["panel-imported"]);
  expect(mocks.notify).toHaveBeenCalledTimes(1);

  // Going back has not stopped anything yet, and can still be refused.
  incoming({ state: "returning", imported: true, leaving: false });
  await tendSiteMoves();
  expect((await getBackupSchedule("shop.example")).enabled).toBe(true);
  incoming({ state: "returning", imported: true, leaving: true });
  await tendSiteMoves();
  expect((await getBackupSchedule("shop.example")).enabled).toBe(false);
});

it("forgets a copy that was removed", async () => {
  await setSiteMeta("shop.example", {
    id: 20004,
    category: "business",
    aliases: [],
    block: "none",
  });
  await receive();
  incoming({ state: "cancelled" });
  await tendSiteMoves();
  expect(await getSiteMeta("shop.example")).toBeNull();
  // A website created later under that address is not touched.
  await setSiteMeta("shop.example", {
    id: 20004,
    category: "business",
    aliases: [],
    block: "none",
  });
  await tendSiteMoves();
  expect(await getSiteMeta("shop.example")).not.toBeNull();
});

it("keeps the records current and stops scheduled work only while away", async () => {
  await saveBackupSchedule("shop.example", schedule);
  await moveStore.mutate((state) => {
    state.outgoing = [
      {
        domain: "shop.example",
        siteId: "7",
        pairingId: ID,
        sentAt: 1,
        origin: "https://new.example",
      } as StoredOutgoingMove,
    ];
  });
  const outgoing = (state: string, settled = false) => {
    mocks.moves.outgoing = [
      { id: ID, state, settled, access: true, domains: ["shop.example"] },
    ];
  };
  outgoing("granted");
  await tendSiteMoves();
  await tendSiteMoves();
  expect(operations()).toEqual(["panel-refresh"]);
  await saveBackupSchedule("shop.example", { ...schedule, hour: 4 });
  await tendSiteMoves();
  expect(operations()).toEqual(["panel-refresh", "panel-refresh"]);

  outgoing("moved");
  await tendSiteMoves();
  outgoing("moved", true);
  await tendSiteMoves();
  expect(operations().slice(2)).toEqual(["panel-settled"]);
  expect((await getBackupSchedule("shop.example")).enabled).toBe(false);

  outgoing("granted");
  await tendSiteMoves();
  expect(await getBackupSchedule("shop.example")).toMatchObject({
    enabled: true,
    hour: 4,
  });
});
