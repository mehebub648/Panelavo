import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const OLD_IP = "203.0.114.10";
const NEW_IP = "198.52.100.20";
type Record_ = { id: string; type: string; content: string; proxied: boolean; ttl: number };
const mocks = vi.hoisted(() => ({
  move: {} as Record<string, unknown>,
  zone: {} as Record<string, unknown[]>,
  publicIps: {} as Record<string, string[]>,
  mutate: vi.fn(),
}));
vi.mock("./service", () => ({
  getIncomingMove: async () => ({ offer: {}, move: mocks.move }),
  recordMove: vi.fn(async () => undefined),
}));
vi.mock("@/server/network/dns", () => ({
  resolveDnsStatus: async (names: string[]) =>
    names.map((name) => ({ name, ips: mocks.publicIps[name] ?? [] })),
  resolveIpv6: async (name: string) =>
    name === "six.elsewhere.test" ? ["2001:db8::1"] : [],
}));
vi.mock("@/server/cloudflare/store", () => ({
  getZones: async () => ({
    zones: [{ id: "z", credentialId: "c", name: "shop.example" }],
  }),
  getNameRecords: async (_u: string, _c: string, _z: string, name: string) =>
    mocks.zone[name] ?? [],
  mutateRecord: mocks.mutate,
}));

import { getMoveDns, pointMoveDns } from "./dns";

const actor = { user: { id: "1" } } as unknown as PanelActor;
const record = (type: string, content: string, change: Partial<Record_> = {}) => ({
  id: `${type}-${content}`,
  type,
  content,
  proxied: false,
  ttl: 300,
  ...change,
});
beforeEach(() => {
  mocks.move = {
    state: "moved",
    returnedAt: null,
    address: NEW_IP,
    oldAddress: OLD_IP,
    summary: { names: ["shop.example", "www.shop.example", "*.shop.example"] },
    websites: [
      {
        oldDomain: `site-20004.${OLD_IP}.sslip.io`,
        domain: `site-20004.${NEW_IP}.sslip.io`,
      },
    ],
  };
  mocks.zone = {};
  mocks.publicIps = {};
});
afterEach(() => vi.clearAllMocks());

const states = async () =>
  Object.fromEntries(
    (await getMoveDns(actor, "id")).names.map((item) => [item.name, item.state]),
  );

describe("DNS after a move", () => {
  it("lists the website's own names with where they lead", async () => {
    mocks.zone["shop.example"] = [record("A", OLD_IP, { proxied: true })];
    mocks.zone["www.shop.example"] = [record("CNAME", "shop.example")];
    mocks.publicIps["www.shop.example"] = [OLD_IP];
    (mocks.move.summary as { names: string[] }).names.push(
      "done.elsewhere.test",
      "six.elsewhere.test",
    );
    mocks.publicIps["done.elsewhere.test"] = [NEW_IP];
    expect(await states()).toEqual({
      "shop.example": "old",
      "www.shop.example": "old",
      "done.elsewhere.test": "done",
      "six.elsewhere.test": "missing",
    });
    const { names, address } = await getMoveDns(actor, "id");
    expect(address).toBe(NEW_IP);
    expect(names.find((item) => item.name.startsWith("six"))?.ipv6).toEqual([
      "2001:db8::1",
    ]);
    expect(names.find((item) => item.name.startsWith("www"))).toMatchObject({
      managed: false,
      problem: expect.stringContaining("shop.example"),
    });
  });

  it("changes the record and keeps its proxy setting and lifetime", async () => {
    mocks.zone["shop.example"] = [record("A", OLD_IP, { proxied: true })];
    await pointMoveDns(actor, "id", { name: "Shop.example." });
    expect(mocks.mutate.mock.calls).toEqual([
      [
        "1",
        "c",
        "z",
        {
          action: "update",
          id: `A-${OLD_IP}`,
          record: {
            type: "A",
            name: "shop.example",
            content: NEW_IP,
            ttl: 300,
            proxied: true,
          },
        },
      ],
    ]);
  });

  it("asks before it replaces other addresses or removes IPv6", async () => {
    mocks.zone["shop.example"] = [
      record("A", OLD_IP),
      record("A", "192.0.32.8"),
      record("AAAA", "2001:db8::2"),
    ];
    const point = (body: object) =>
      pointMoveDns(actor, "id", { name: "shop.example", ...body });
    await expect(point({})).rejects.toThrow("192.0.32.8");
    await expect(point({ replace: true })).rejects.toThrow("2001:db8::2");
    expect(mocks.mutate).not.toHaveBeenCalled();
    await point({ replace: true, removeIpv6: true });
    expect(mocks.mutate.mock.calls.map(([, , , input]) => [input.action, input.id])).toEqual([
      ["update", `A-${OLD_IP}`],
      ["delete", "A-192.0.32.8"],
      ["delete", "AAAA-2001:db8::2"],
    ]);
  });

  it("only touches names of this website, and never a CNAME", async () => {
    await expect(
      pointMoveDns(actor, "id", { name: "mail.shop.example" }),
    ).rejects.toThrow("not part of the website");
    mocks.zone["www.shop.example"] = [record("CNAME", "cdn.example.net")];
    await expect(
      pointMoveDns(actor, "id", { name: "www.shop.example" }),
    ).rejects.toThrow("cdn.example.net");
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("points back to the old server after going back", async () => {
    mocks.move = { ...mocks.move, state: "ready" };
    await expect(getMoveDns(actor, "id")).rejects.toThrow("not moved yet");
    mocks.move = { ...mocks.move, returnedAt: 1 };
    mocks.zone["shop.example"] = [record("A", NEW_IP)];
    expect(await getMoveDns(actor, "id")).toMatchObject({
      address: OLD_IP,
      back: true,
    });
    await pointMoveDns(actor, "id", { name: "shop.example" });
    expect(mocks.mutate.mock.calls[0][3].record.content).toBe(OLD_IP);
  });
});
