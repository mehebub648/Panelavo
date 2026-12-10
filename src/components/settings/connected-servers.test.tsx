// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectedServers } from "./connected-servers";
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const connection = {
  id: "43ac18c4-e183-4e0b-9fcb-e333bb71e171",
  label: "Server 2",
  origin: "https://panel.two.example",
  status: "active",
  fullAccess: true,
};

function stubConnections(outgoing: (typeof connection)[] = []) {
  const fetcher = vi.fn().mockResolvedValue({
    json: async () => ({ success: true, data: { outgoing, incoming: [] } }),
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

describe("legacy connected servers", () => {
  it("explains the retirement and offers no way to add servers", async () => {
    const fetcher = stubConnections();
    render(<ConnectedServers apiBase="/api/fleet/servers/remote/proxy" />);
    expect(
      await screen.findByText("No servers are connected."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Connecting new servers here is retired."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /token/i }),
    ).not.toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith(
      "/api/fleet/servers/remote/proxy/api/connections",
      { cache: "no-store" },
    );
  });

  it("disconnects an existing server only after the typed confirmation", async () => {
    const fetcher = stubConnections([connection]);
    render(<ConnectedServers />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect server" });
    const confirm = within(dialog).getByRole("button", { name: "Disconnect" });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "DISCONNECT SERVER" },
    });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        "/api/connections",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            action: "disconnect",
            id: connection.id,
            direction: "outgoing",
            confirmation: "DISCONNECT SERVER",
          }),
        }),
      ),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
