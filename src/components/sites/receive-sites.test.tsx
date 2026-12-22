// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IncomingMove } from "@/server/moves/service";
import { ReceiveSites } from "./receive-sites";

const requests: { url: string; body: unknown }[] = [];
beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, body: init?.body && JSON.parse(String(init.body)) });
      return Response.json({
        success: true,
        data: url.endsWith("/dns")
          ? {
              address: "198.52.100.20",
              back: false,
              names: [
                {
                  name: "shop.example",
                  state: "old",
                  current: ["203.0.114.10"],
                  ipv6: ["2001:db8::1"],
                  managed: true,
                },
              ],
            }
          : { ...move("review"), id: "m" },
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const offer = {
  origin: "https://old.example",
  address: "203.0.114.10",
  receivedAt: Date.now(),
  website: {
    domain: "shop.example",
    type: "php",
    panelVersion: "0.1.392",
    aliases: [],
    websites: [{ domain: "shop.example" }, { domain: "api.example" }],
  },
};
function move(state: string, change: object = {}) {
  return {
    id: "m",
    createdAt: Date.now(),
    expiresAt: 0,
    offer,
    move: {
      id: "m",
      state,
      busy: false,
      finishing: false,
      cancelling: false,
      error: null,
      progress: null,
      review: null,
      summary: null,
      websites: [
        {
          oldDomain: "shop.example",
          domain: "shop.example",
          user: "shop-2",
          oldUser: "shop",
          ports: [[20004, 20009]],
          siteId: null,
        },
      ],
      estimate: null,
      readyAt: null,
      returnedAt: null,
      offline: null,
      closedAt: null,
      report: null,
      ...change,
    },
  } as unknown as IncomingMove;
}
const show = (...moves: IncomingMove[]) =>
  render(<ReceiveSites initialMoves={moves} />);
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

it("shows a waiting code and asks for the match code of an offer", async () => {
  show(
    { id: "a", createdAt: Date.now(), expiresAt: 0, code: "pvmove1.abc" },
    { ...move("review"), move: undefined },
  );
  expect(screen.getByText("pvmove1.abc")).toBeTruthy();
  expect(screen.getByText(/with 1 project endpoint/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Match code"), {
    target: { value: "ab12-cd34-ef56-7890" },
  });
  press("Connect and check");
  await waitFor(() =>
    expect(requests[0]).toEqual({
      url: "/api/site-moves/m",
      body: { action: "begin", matchCode: "ab12-cd34-ef56-7890" },
    }),
  );
});

it("copies only after every notice was read, and never past a blocker", async () => {
  const digest = "a".repeat(64);
  const review = {
    digest,
    at: 1,
    blockers: [],
    notices: [{ code: "x", message: "It gets another user name.", ask: true }],
  };
  const { unmount } = show(move("review", { review }));
  expect(screen.getByText(/user shop becomes shop-2, port 20004 becomes 20009/)).toBeTruthy();
  const start = screen.getByRole("button", { name: "Start copying" }) as HTMLButtonElement;
  expect(start.disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  press("Start copying");
  await waitFor(() =>
    expect(requests[0]?.body).toEqual({ action: "copy", digest, agreed: true }),
  );
  unmount();

  show(
    move("review", {
      review: { ...review, blockers: [{ code: "disk", message: "The disk is full." }] },
    }),
  );
  expect(screen.getByText("The disk is full.")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Start copying" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it("says how long a switch takes and confirms a long one", async () => {
  show(move("ready", { estimate: 600, readyAt: 1 }));
  press("Switch now");
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText(/about 10 minutes/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Switch now" }));
  await waitFor(() =>
    expect(requests.some(({ body }) => JSON.stringify(body) === '{"action":"switch","acceptLongDowntime":true}')).toBe(true),
  );
});

it("shows the progress of a running copy", () => {
  show(
    move("copying", {
      busy: true,
      progress: { label: "Copying files", done: 25, total: 100 },
    }),
  );
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
});

it("finishes a move only once the panel took over the settings", () => {
  const button = () =>
    screen.getByRole("button", { name: "Finish move" }) as HTMLButtonElement;
  show(move("moved", { panelReady: true, imported: false }));
  expect(button().disabled).toBe(true);
  cleanup();
  show(move("moved", { panelReady: true, imported: true }));
  expect(button().disabled).toBe(false);
});

it("guides through DNS after the switch and guards the way back", async () => {
  show(
    move("moved", {
      offline: 31,
      report: { problems: ["A cron job failed."], again: ["Approve Docker again."] },
    }),
  );
  expect(screen.getByText(/offline for 31 seconds/)).toBeTruthy();
  expect(screen.getByText("A cron job failed.")).toBeTruthy();
  expect(screen.getByText("Approve Docker again.")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Change in Cloudflare" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Change DNS" }),
  );
  await waitFor(() =>
    expect(requests.at(-1)?.body).toEqual({
      name: "shop.example",
      replace: false,
      removeIpv6: true,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  press("Go back to the old server");
  const confirm = within(screen.getByRole("dialog")).getByRole("button", {
    name: "Go back",
  }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
});
