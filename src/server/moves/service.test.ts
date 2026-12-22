import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import type { SiteMoveOperation } from "@/types/site-moves";

const OLD_IP = "203.0.114.10";
const NEW_IP = "198.52.100.20";
const HOST_KEY = `ssh-ed25519 ${"H".repeat(68)}`;
const SSH_KEY = `ssh-ed25519 ${"K".repeat(68)}`;

const mocks = vi.hoisted(() => ({
  server: "old" as "old" | "new",
  post: vi.fn(),
  root: vi.fn(),
  sites: {} as Record<string, { id: string; domain: string; appPort?: number }[]>,
  moves: {} as Record<string, { incoming: unknown[]; outgoing: unknown[] }>,
  ready: true,
}));
vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: () => `${mocks.server}.example`,
  getPanelKnownDomains: () => [`${mocks.server}.example`],
}));
vi.mock("@/server/network/public-origin", async (original) => ({
  ...(await original<object>()),
  postPublicJson: mocks.post,
}));
vi.mock("@/server/network/system-status", () => ({
  getSystemStatus: async () => ({
    ready: mocks.ready,
    reason: "No wildcard.",
    serverIp: mocks.server === "old" ? "203.0.114.10" : "198.52.100.20",
    baseDomain: "panel.example",
  }),
}));
vi.mock("@/server/security/log", () => ({
  audit: vi.fn(async () => undefined),
  auditContext: (value: unknown) => value,
}));
vi.mock("@/server/cloudpanel/live-client", () => ({
  listRootMoves: async () => mocks.moves[mocks.server],
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    listSites: async () => mocks.sites[mocks.server],
    listUsers: async () => [
      { username: "anna", panelRole: "admin", sites: ["shop.example"] },
      { username: "bert", panelRole: "admin", sites: ["other.example"] },
    ],
    manageSiteMove: async (_session: unknown, input: SiteMoveOperation) =>
      mocks.root(input),
  }),
}));

import { getBackupSchedule, saveBackupSchedule } from "@/server/backups/schedule";
import { getSiteMeta, setSiteMeta } from "@/server/sites/site-meta";
import { newMoveKey, signOffer } from "./pairing";
import { moveStore } from "./store";
import {
  beginMove,
  createMoveCode,
  endOutgoingMove,
  getOutgoingMove,
  listIncomingMoves,
  manageIncomingMove,
  manageOutgoingMove,
  previewOutgoingMove,
  receiveMoveOffer,
  removeIncomingMove,
  sendMoveOffer,
} from "./service";

const actor = {
  user: { id: "1", username: "root-admin", panelRole: "super-admin" },
  cloudPanel: {},
  authentication: "session",
} as unknown as PanelActor;

const directories: Record<string, string> = {};
/** Runs as one of the two servers: each has its own data folder and address. */
async function on<T>(server: "old" | "new", work: () => Promise<T>) {
  const previous = [process.env.PANEL_DATA_DIR, mocks.server] as const;
  process.env.PANEL_DATA_DIR = directories[server];
  mocks.server = server;
  try {
    return await work();
  } finally {
    [process.env.PANEL_DATA_DIR, mocks.server] = previous;
  }
}
const calls = (operation: string) =>
  mocks.root.mock.calls
    .map(([input]) => input as Record<string, unknown>)
    .filter((input) => input.operation === operation);

const original = process.env.PANEL_DATA_DIR;
beforeEach(async () => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = "x".repeat(32);
  for (const server of ["old", "new"])
    directories[server] = await mkdtemp(join(tmpdir(), `panelavo-move-${server}-`));
  mocks.ready = true;
  mocks.sites = {
    old: [
      { id: "7", domain: "Shop.example" },
      { id: "8", domain: `site-21001.${OLD_IP}.old.test` },
    ],
    new: [{ id: "1", domain: "other.example" }],
  };
  mocks.moves = {
    old: { incoming: [], outgoing: [] },
    new: { incoming: [], outgoing: [] },
  };
  mocks.root.mockImplementation((input: SiteMoveOperation) => {
    switch (input.operation) {
      case "prepare":
        return { publicKey: SSH_KEY };
      case "identity":
        return { port: 22, hostKey: HOST_KEY, redis: [{ number: 0, keys: 3 }] };
      case "grant": {
        const move = {
          id: input.id,
          state: "granted",
          access: true,
          domains: input.members.map((member) => member.domain),
        };
        mocks.moves.old = { incoming: [], outgoing: [move] };
        return move;
      }
      case "begin": {
        const move = { id: input.id, state: "connecting", busy: true };
        mocks.moves.new = { incoming: [move], outgoing: [] };
        return move;
      }
      default:
        return { id: "id" in input ? input.id : "", state: "done" };
    }
  });
  mocks.post.mockImplementation((_origin: string, _path: string, body: unknown) =>
    on("new", () => receiveMoveOffer(JSON.parse(JSON.stringify(body)))),
  );
  // The website and one project endpoint, as Panelavo stores them.
  await on("old", async () => {
    await setSiteMeta("shop.example", {
      id: 20004,
      category: "business",
      aliases: ["www.shop.example"],
      block: "none",
    });
    await setSiteMeta(`site-21001.${OLD_IP}.old.test`, {
      id: 21001,
      category: "business",
      aliases: ["api.shop.example"],
      block: "none",
      parent: "shop.example",
    });
  });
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
const send = (code?: string, redis?: number[]) =>
  on("old", () => sendMoveOffer(actor, "shop.example", { code, redis }));
/** Pairs both servers; returns the move id and what the old server shows. */
async function pair() {
  const sent = await send(await newCode(), [0]);
  const [{ id }] = await on("new", () => listIncomingMoves(actor));
  return { id, matchCode: sent!.matchCode };
}

describe("pairing two servers", () => {
  it("shares the website only after the new server accepted it", async () => {
    const code = await newCode();
    mocks.post.mockRejectedValueOnce(new Error("down"));
    await expect(send(code)).rejects.toThrow("did not accept");
    expect(calls("grant")).toEqual([]);
    expect(
      await on("old", () => getOutgoingMove(actor, "shop.example")),
    ).toBeNull();

    const sent = await send(code, [0]);
    expect(sent?.matchCode).toMatch(/^([0-9A-F]{4}-){3}[0-9A-F]{4}$/);
    expect(calls("grant")[0]).toMatchObject({
      members: [
        { domain: "shop.example" },
        { domain: `site-21001.${OLD_IP}.old.test` },
      ],
      redis: [0],
      publicKey: SSH_KEY,
      panel: {
        admins: ["anna"],
        websites: [{ domain: "shop.example" }, {}],
      },
    });
    const [move] = await on("new", () => listIncomingMoves(actor));
    expect(move.code).toBeUndefined();
    expect(move.offer).toMatchObject({
      origin: "https://old.example",
      address: OLD_IP,
      website: { domain: "shop.example", aliases: ["www.shop.example", "api.shop.example"] },
    });
    // The new server never tells what it expects: a person types it.
    expect(JSON.stringify(move)).not.toContain(sent!.matchCode);
    expect(JSON.stringify(move)).not.toContain("privateKey");
    const stored = await readFile(join(directories.new, "site-moves.enc"), "utf8");
    expect(stored).not.toContain("shop.example");
  });

  it("shows what will be shared before sending anything", async () => {
    const code = await newCode();
    const preview = await on("old", () =>
      previewOutgoingMove(actor, "shop.example", code),
    );
    expect(preview).toEqual({
      origin: "https://new.example",
      websites: ["Shop.example", `site-21001.${OLD_IP}.old.test`],
      redis: [{ number: 0, keys: 3 }],
    });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(calls("grant")).toEqual([]);
  });

  it("renews the access without a new code", async () => {
    await pair();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await send();
    expect(calls("grant")).toHaveLength(2);
    expect(calls("grant")[1]).toMatchObject({ redis: [0] });
  });

  it("does not let anyone else replace the offered website", async () => {
    await pair();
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

  it("rejects replayed, altered, misdirected, late and private offers", async () => {
    const { id } = await pair();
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
    await on("new", () => removeIncomingMove(actor, id));
    await refused(signed({ sentAt: Date.now() }));
    const second = await on("new", () => createMoveCode(actor));
    const fresh = { pairingId: second.id, sentAt: Date.now() };
    await refused(signed({ ...fresh, target: "https://elsewhere.example" }));
    await refused(signed({ ...fresh, sentAt: Date.now() - 11 * 60_000 }));
    await refused(
      signed({ ...fresh, targetSshKey: `ssh-ed25519 ${"X".repeat(68)}` }),
    );
    for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254"])
      await refused(
        signed({ ...fresh, ssh: { address, port: 22, hostKey: HOST_KEY } }),
      );
    // The same offer without those faults is accepted.
    await on("new", () => receiveMoveOffer(signed(fresh)));
  });

  it("expires an unused code after a day", async () => {
    const code = await newCode();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
    expect(await on("new", () => listIncomingMoves(actor))).toEqual([]);
    await expect(send(code)).rejects.toThrow("did not accept");
  });

  it("refuses its own codes, malformed codes and other callers", async () => {
    const own = (await on("old", () => createMoveCode(actor))).code as string;
    await expect(send(own)).rejects.toThrow("same server");
    await expect(send("nonsense")).rejects.toThrow("not a valid move code");
    await expect(
      on("old", () =>
        sendMoveOffer(actor, `site-21001.${OLD_IP}.old.test`, { code: own }),
      ),
    ).rejects.toThrow("project endpoint of shop.example");
    const manager = {
      ...actor,
      user: { ...actor.user, panelRole: "manager" },
    } as PanelActor;
    await expect(on("new", () => createMoveCode(manager))).rejects.toThrow("Super Admin");
    await expect(on("new", () => listIncomingMoves(manager))).rejects.toThrow("Super Admin");
    // An AI app may follow a move, but never connect two servers.
    const assistant = { ...actor, authentication: "mcp" } as PanelActor;
    const { id } = await pair();
    mocks.root.mockClear();
    await expect(on("new", () => createMoveCode(assistant))).rejects.toThrow("browser");
    await expect(
      on("new", () =>
        manageIncomingMove(assistant, id, { action: "begin", matchCode: "x" }),
      ),
    ).rejects.toThrow("browser");
    for (const action of ["send", "restart"])
      await expect(
        on("old", () => manageOutgoingMove(assistant, "shop.example", { action })),
      ).rejects.toThrow("browser");
    expect(mocks.root).not.toHaveBeenCalled();
    expect(await on("new", () => listIncomingMoves(assistant))).toHaveLength(1);
  });
});

describe("starting a move", () => {
  it("keeps numbers and replaces only addresses made from the old IP", async () => {
    const { id, matchCode } = await pair();
    await on("new", () =>
      beginMove(actor, id, matchCode.toLowerCase().replaceAll("-", " ")),
    );
    const endpoint = `site-21001.${NEW_IP}.panel.example`;
    expect(calls("begin")[0]).toMatchObject({
      id,
      source: { address: OLD_IP, port: 22, hostKey: HOST_KEY },
      address: NEW_IP,
      websites: [
        { oldDomain: "shop.example", domain: "shop.example", number: 20004 },
        {
          oldDomain: `site-21001.${OLD_IP}.old.test`,
          domain: `site-21001.${OLD_IP}.old.test`,
          number: 21001,
        },
      ].map((website, index) =>
        index ? { ...website, domain: endpoint } : website,
      ),
    });
    expect(await on("new", () => getSiteMeta(endpoint))).toMatchObject({
      id: 21001,
    });
    const [move] = await on("new", () => listIncomingMoves(actor));
    expect(move.move).toMatchObject({ state: "connecting" });
  });

  it("gives a website another number when its own is taken", async () => {
    mocks.sites.new.push({ id: "2", domain: "busy.example", appPort: 20004 });
    const { id, matchCode } = await pair();
    await on("new", () => beginMove(actor, id, matchCode));
    const [{ websites }] = calls("begin") as unknown as {
      websites: { domain: string; number: number }[];
    }[];
    expect(websites[0].domain).toBe("shop.example");
    expect(websites[0].number).not.toBe(20004);
  });

  it("refuses a wrong match code and reserves nothing", async () => {
    const { id } = await pair();
    await expect(
      on("new", () => beginMove(actor, id, "AAAA-BBBB-CCCC-DDDD")),
    ).rejects.toThrow("not the match code");
    expect(calls("begin")).toEqual([]);
    expect(await on("new", () => getSiteMeta("shop.example"))).toBeNull();
  });

  it("gives reserved numbers back when the move cannot start", async () => {
    const { id, matchCode } = await pair();
    mocks.root.mockImplementationOnce(() => {
      throw new Error("no root service");
    });
    await expect(on("new", () => beginMove(actor, id, matchCode))).rejects.toThrow(
      "no root service",
    );
    expect(await on("new", () => getSiteMeta("shop.example"))).toBeNull();

    mocks.sites.new.push({ id: "3", domain: "shop.example" });
    await expect(on("new", () => beginMove(actor, id, matchCode))).rejects.toThrow(
      "already exists on this server",
    );
    mocks.sites.new.pop();
    mocks.ready = false;
    await expect(on("new", () => beginMove(actor, id, matchCode))).rejects.toThrow(
      "cannot create website addresses yet",
    );
    expect(await on("new", () => getSiteMeta("shop.example"))).toBeNull();
  });

  it("asks before a long time offline", async () => {
    const { id, matchCode } = await pair();
    await on("new", () => beginMove(actor, id, matchCode));
    const step = (body: object) =>
      on("new", () => manageIncomingMove(actor, id, body));
    mocks.moves.new.incoming = [{ id, state: "ready", estimate: 600 }];
    await expect(step({ action: "switch" })).rejects.toThrow("about 10 minutes");
    expect(calls("switch")).toEqual([]);
    await step({ action: "switch", acceptLongDowntime: true });
    expect(calls("switch")).toEqual([{ operation: "switch", id }]);
    mocks.moves.new.incoming = [{ id, state: "ready", estimate: 40 }];
    await step({ action: "switch" });
    expect(calls("switch")).toHaveLength(2);
  });
});

describe("ending a move", () => {
  it("removes an unused offer and releases what it reserved", async () => {
    const { id, matchCode } = await pair();
    await on("new", () => beginMove(actor, id, matchCode));
    mocks.moves.new.incoming = [{ id, state: "cancelled" }];
    await on("new", () => removeIncomingMove(actor, id));
    expect(calls("discard")).toEqual([{ operation: "discard", id }]);
    expect(await on("new", () => getSiteMeta("shop.example"))).toBeNull();
    expect(await on("new", () => listIncomingMoves(actor))).toEqual([]);
  });

  it("keeps the entry of a website that has moved away", async () => {
    await pair();
    expect(await on("old", () => endOutgoingMove(actor, "shop.example"))).toBeNull();
    expect(calls("source-close")).toHaveLength(1);
    expect(await on("old", () => getOutgoingMove(actor, "shop.example"))).toBeNull();

    mocks.moves.old.outgoing = [];
    await pair();
    const [move] = mocks.moves.old.outgoing as { state: string }[];
    move.state = "moved";
    const left = await on("old", () => endOutgoingMove(actor, "shop.example"));
    expect(left?.move).toMatchObject({ state: "moved", access: false });
    expect(await on("old", () => getOutgoingMove(actor, "shop.example"))).not.toBeNull();
    await expect(send(await newCode())).rejects.toThrow("already moved");
  });

  it("closes a move that came back and turns its scheduled work on again", async () => {
    await pair();
    const schedule = { enabled: true, frequency: "daily" as const, hour: 3, retention: 5 };
    await on("old", async () => {
      await saveBackupSchedule("shop.example", { ...schedule, enabled: false });
      await moveStore.mutate((state) => {
        state.outgoing[0].paused = { "shop.example": { backups: true } };
      });
    });
    // Its access had expired, but the key of the new server is still there.
    Object.assign(mocks.moves.old.outgoing[0] as object, { access: false });
    expect(await on("old", () => endOutgoingMove(actor, "shop.example"))).toBeNull();
    expect(calls("source-close")).toHaveLength(1);
    expect((await on("old", () => getBackupSchedule("shop.example"))).enabled).toBe(true);
  });
});
