// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MoveSite } from "./move-site";

const bodies: unknown[] = [];
let current: unknown = null;
const answer = (init?: RequestInit) => {
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (body) bodies.push(body);
  if (body?.action === "preview")
    return {
      origin: "https://new.example",
      websites: ["shop.example"],
      redis: [{ number: 2, keys: 1 }],
    };
  if (body?.action === "send")
    return {
      origin: "https://new.example",
      sentAt: Date.now(),
      matchCode: "AB12-CD34-EF56-7890",
      move: { state: "granted", access: true, expiresAt: Date.now() / 1000 + 999 },
    };
  return current;
};
vi.stubGlobal(
  "fetch",
  vi.fn(async (_url: string, init?: RequestInit) =>
    Response.json({ success: true, data: answer(init) }),
  ),
);
afterEach(() => {
  cleanup();
  bodies.length = 0;
  current = null;
});

it("shows what is shared before giving access, then the match code", async () => {
  render(<MoveSite domain="shop.example" defaultOpen />);
  fireEvent.change(screen.getByLabelText("Move code"), {
    target: { value: " pvmove1.abc " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByLabelText(/Database 2 \(1 key\)/));
  expect(bodies).toEqual([{ action: "preview", code: "pvmove1.abc" }]);
  fireEvent.click(screen.getByRole("button", { name: "Allow access" }));
  expect(await screen.findByText("AB12-CD34-EF56-7890")).toBeTruthy();
  expect(bodies.at(-1)).toEqual({
    action: "send",
    code: "pvmove1.abc",
    redis: [2],
  });
});

it("lets an ended access start again without a new code", async () => {
  current = {
    origin: "https://new.example",
    sentAt: 1,
    matchCode: "x",
    move: { state: "closed", access: false },
  };
  render(<MoveSite domain="shop.example" defaultOpen />);
  fireEvent.click(await screen.findByRole("button", { name: "Allow access again" }));
  expect(await screen.findByText("AB12-CD34-EF56-7890")).toBeTruthy();
  expect(bodies).toEqual([{ action: "send" }]);
});

it("guards starting the old copy of a website that moved away", async () => {
  current = {
    origin: "https://new.example",
    sentAt: 1,
    matchCode: "x",
    move: { state: "moved", access: false, movedAt: 1 },
  };
  render(<MoveSite domain="shop.example" defaultOpen />);
  fireEvent.click(await screen.findByRole("button", { name: "Start it here again" }));
  expect(screen.queryByRole("button", { name: "End access" })).toBeNull();
  const confirm = screen.getByRole("button", { name: "Start here" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "shop.example" },
  });
  fireEvent.click(confirm);
  await waitFor(() => expect(bodies.at(-1)).toEqual({ action: "restart" }));
});
