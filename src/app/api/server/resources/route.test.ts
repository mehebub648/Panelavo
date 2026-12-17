import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const point = (t: number) => ({ t, cpu: 1, mem: 2, disk: 3 });
const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  snapshot: vi.fn(),
  history: vi.fn(),
  hourly: vi.fn(),
}));
vi.mock("@/server/auth/require-user", () => ({
  requireUser: mocks.requireUser,
}));
vi.mock("@/server/system/resource-snapshot", () => ({
  getServerResourceSnapshot: mocks.snapshot,
}));
vi.mock("@/server/system/resource-websites", () => ({
  nameResourceWebsites: async (value: unknown) => value,
}));
vi.mock("@/server/system/resource-history", () => ({
  getResourceHistory: mocks.history,
  getHourlyResourceHistory: mocks.hourly,
}));

import { GET } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireUser.mockResolvedValue({
    user: { panelRole: "manager" },
    record: { cloudPanel: {} },
  });
  mocks.snapshot.mockResolvedValue({ websites: [] });
  mocks.history.mockResolvedValue([point(1), point(2), point(3)]);
  mocks.hourly.mockResolvedValue([point(10), point(20)]);
});

const get = (query = "") =>
  GET(new NextRequest(`https://server.example/api/server/resources${query}`));

it("returns the full history on a first load", async () => {
  const body = await (await get()).json();
  expect(body.data.delta).toBe(false);
  expect(body.data.history).toHaveLength(3);
  expect(body.data.hourly).toHaveLength(2);
});

it("returns only points newer than the ones the page has", async () => {
  const body = await (await get("?since=2&hourlySince=20")).json();
  expect(body.data.delta).toBe(true);
  expect(body.data.history).toEqual([point(3)]);
  expect(body.data.hourly).toEqual([]);
});
