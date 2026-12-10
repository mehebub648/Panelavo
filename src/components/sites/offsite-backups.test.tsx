// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OffsiteBackups } from "./offsite-backups";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderBackups() {
  render(
    <OffsiteBackups
      domain="example.test"
      canWrite
      snapshots={[]}
      initialData={{
        destination: {
          enabled: true,
          endpoint: "https://s3.example.test",
          region: "auto",
          bucket: "backups",
          prefix: "panelavo",
          accessKeyId: "key",
          hasSecret: true,
          forcePathStyle: false,
        },
        items: [
          { id: "snap-1", bytes: 1024, modifiedAt: "2026-12-01T00:00:00Z" },
        ],
      }}
    />,
  );
}

describe("Off-site backup confirmations", () => {
  it("does nothing until a restore is confirmed in the dialog", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { items: [] } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    renderBackups();

    fireEvent.click(screen.getByRole("button", { name: /restore/i }));
    expect(
      screen.getByRole("dialog", { name: "Restore snap-1 from off-site?" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /restore/i }));
    fireEvent.click(
      screen.getAllByRole("button", { name: "Restore" }).at(-1)!,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      action: "restore",
      id: "snap-1",
    });
  });

  it("asks before deleting an off-site copy", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderBackups();
    fireEvent.click(
      screen.getByRole("button", { name: "Delete off-site copy snap-1" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Delete off-site copy snap-1?" }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
