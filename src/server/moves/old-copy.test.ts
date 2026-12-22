import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sent: [] as { sentAt?: number }[],
  records: [] as { type: string; content: string }[],
  list: vi.fn(async () => ({
    outgoing: [
      {
        state: "moved",
        domains: ["shop.example", "site-9.203.0.113.7.sslip.io"],
        names: ["shop.example", "www.shop.example", "site-9.203.0.113.7.sslip.io"],
        newAddress: "198.51.100.4",
      },
    ],
  })),
}));
vi.mock("@/server/cloudpanel/live-client", () => ({ listRootMoves: mocks.list }));
vi.mock("./store", () => ({
  moveStore: { load: async () => ({ outgoing: mocks.sent }) },
}));
vi.mock("@/server/cloudflare/store", () => ({
  getZones: async () => ({
    zones: [
      { name: "example", id: "z1", credentialId: "c" },
      { name: "sslip.io", id: "z2", credentialId: "c" },
    ],
  }),
  getNameRecords: async (_user: string, _credential: string, _zone: string, name: string) =>
    name === "www.shop.example" || name.endsWith("sslip.io") ? mocks.records : [],
}));

import type { PanelActor } from "@/server/auth/site-access";
import { checkOldCopy } from "./old-copy";

const actor = { user: { id: "1" } } as PanelActor;
const check = (domain: string) =>
  checkOldCopy(actor, domain, [], async () => "203.0.113.7");
beforeEach(() => {
  mocks.sent = [{ sentAt: 1 }];
  mocks.records = [{ type: "A", content: "203.0.113.7" }];
  mocks.list.mockClear();
});

it("keeps an old copy while Cloudflare still sends visitors to it", async () => {
  await expect(check("shop.example")).rejects.toThrow(
    /www\.shop\.example still points to this server.*198\.51\.100\.4/,
  );
  mocks.records = [{ type: "A", content: "198.51.100.4" }];
  expect(await check("shop.example")).toBe(true);
});

it("does not look at moves for other websites", async () => {
  expect(await check("other.example")).toBe(false);
  mocks.sent = [];
  mocks.list.mockClear();
  expect(await check("shop.example")).toBe(false);
  expect(mocks.list).not.toHaveBeenCalled();
});
