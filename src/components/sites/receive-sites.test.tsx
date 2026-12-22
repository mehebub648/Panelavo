// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { IncomingMove } from "@/server/moves/service";
import { ReceiveSites } from "./receive-sites";

afterEach(() => vi.unstubAllGlobals());

it("shows a waiting code and the check result of an offered website", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        success: true,
        data: {
          ready: false,
          findings: [
            { level: "blocker", title: "Not enough disk space", detail: "Too large." },
          ],
          moves: ["Files, including .env"],
          setUpAgain: ["Old backups, which stay on the old server"],
          requiredBytes: null,
        },
      }),
    ),
  );
  const moves = [
    { id: "a", createdAt: Date.now(), expiresAt: 0, code: "pvmove1.abc" },
    {
      id: "b",
      createdAt: Date.now(),
      expiresAt: 0,
      offer: {
        origin: "https://old.example",
        receivedAt: Date.now(),
        matchCode: "AB12-CD34",
        inventory: { domain: "shop.example", type: "php" },
      },
    },
  ] as unknown as IncomingMove[];
  render(<ReceiveSites initialMoves={moves} />);
  expect(screen.getByText("pvmove1.abc")).toBeTruthy();
  expect(screen.getByText("AB12-CD34")).toBeTruthy();
  expect(await screen.findByText("Not enough disk space")).toBeTruthy();
  expect(screen.getByText("This website cannot move here yet.")).toBeTruthy();
});
