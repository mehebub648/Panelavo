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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerSwitchDropdown } from "./server-switch-dropdown";

const connection = "11111111-1111-4111-8111-111111111111";
const secondConnection = "22222222-2222-4222-8222-222222222222";
const ready = {
  state: "ready",
  account: { username: "alice" },
  servers: [
    {
      id: connection,
      origin: "https://first.example",
      serverIp: "91.108.104.57",
      region: "Mumbai, India",
      localUsername: "local-alice",
      status: "active",
      current: true,
      label: "Production",
    },
    {
      id: secondConnection,
      origin: "https://second.example",
      serverIp: "203.0.113.9",
      region: "Frankfurt, Germany",
      localUsername: "alice-two",
      status: "active",
      current: false,
      label: null,
    },
  ],
};
const response = (data: unknown) => ({
  json: async () => ({ success: true, data }),
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(ready)));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Native account server dropdown", () => {
  it("loads only on opening and shows searchable IP/region links with exact new-tab SSO", async () => {
    render(<ServerSwitchDropdown />);
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch server" }), {
      key: "Enter",
    });
    const first = await screen.findByRole("menuitem", {
      name: /91\.108\.104\.57/,
    });
    expect(fetch).toHaveBeenCalledWith(
      "/api/account/servers",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(first).toHaveAttribute(
      "href",
      `https://first.example/api/auth/panelavo/start?connection=${connection}`,
    );
    expect(first).toHaveAttribute("target", "_blank");
    expect(first).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Mumbai, India")).toBeVisible();
    expect(
      screen.getByPlaceholderText("Search by IP, label or region"),
    ).toBeVisible();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search connected servers" }),
      { target: { value: "Production" } },
    );
    expect(
      screen.getByRole("menuitem", { name: /91\.108\.104\.57/ }),
    ).toBeVisible();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search connected servers" }),
      { target: { value: "Frankfurt" } },
    );
    expect(
      screen.queryByRole("menuitem", { name: /91\.108\.104\.57/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /203\.0\.113\.9/ }),
    ).toHaveAttribute(
      "href",
      `https://second.example/api/auth/panelavo/start?connection=${secondConnection}`,
    );
    expect(
      screen.queryByRole("link", { name: "Switch server" }),
    ).not.toBeInTheDocument();
  });

  it("refreshes after returning from Panelavo sign-in without navigating the original panel", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      response({
        state: "sign_in",
        servers: [],
        signInUrl: `/api/auth/panelavo/start?connection=${connection}`,
      }) as Response,
    );
    render(<ServerSwitchDropdown initialOpen />);
    const signIn = await screen.findByRole("link", {
      name: "Sign in with Panelavo",
    });
    expect(signIn).toHaveAttribute(
      "href",
      `/api/auth/panelavo/start?connection=${connection}`,
    );
    expect(signIn).toHaveAttribute("target", "_blank");
    fireEvent(window, new Event("focus"));
    await screen.findByRole("menuitem", { name: /91\.108\.104\.57/ });
    expect(
      screen.queryByRole("link", { name: "Sign in with Panelavo" }),
    ).not.toBeInTheDocument();
  });

  it("keeps account choice inside the dropdown", async () => {
    const link = "33333333-3333-4333-8333-333333333333";
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        response({
          state: "choose_account",
          servers: [],
          accounts: [{ id: link, username: "alice" }],
        }) as Response,
      )
      .mockResolvedValueOnce(response(ready) as Response)
      .mockResolvedValueOnce(response({ label: "Primary" }) as Response);
    render(<ServerSwitchDropdown initialOpen />);
    fireEvent.click(await screen.findByRole("menuitem", { name: "alice" }));
    await screen.findByRole("menuitem", { name: /91\.108\.104\.57/ });
    expect(fetch).toHaveBeenLastCalledWith(
      `/api/account/servers?account=${link}`,
      expect.anything(),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Edit label for 91.108.104.57",
      }),
    );
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Server label for 91.108.104.57",
      }),
      { target: { value: " Primary " } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("91.108.104.57 (Primary)")).toBeVisible();
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/account/servers",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          connectionId: connection,
          label: "Primary",
          accountId: link,
        }),
      }),
    );
  });

  it("edits a label in place without opening or changing the manager link", async () => {
    vi.mocked(fetch).mockImplementation(async (_input, init) =>
      init?.method === "POST"
        ? (response({ label: "Main server" }) as Response)
        : (response(ready) as Response),
    );
    render(<ServerSwitchDropdown initialOpen />);
    const manager = await screen.findByRole("menuitem", {
      name: /91\.108\.104\.57/,
    });
    const href = manager.getAttribute("href");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Edit label for 91.108.104.57",
      }),
    );
    expect(
      screen.getByRole("textbox", {
        name: "Server label for 91.108.104.57",
      }),
    ).toHaveValue("Production");
    expect(
      screen.getByRole("menu", { name: "Switch server" }),
    ).toBeVisible();
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Server label for 91.108.104.57",
      }),
      { target: { value: "Main server" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const updated = await screen.findByRole("menuitem", {
      name: /91\.108\.104\.57 \(Main server\)/,
    });
    expect(updated).toHaveAttribute("href", href);
    expect(updated).toHaveAttribute("target", "_blank");
  });

  it("cancels with Escape and clears a label with Enter", async () => {
    vi.mocked(fetch).mockImplementation(async (_input, init) =>
      init?.method === "POST"
        ? (response({ label: null }) as Response)
        : (response(ready) as Response),
    );
    render(<ServerSwitchDropdown initialOpen />);
    await screen.findByRole("menuitem", { name: /91\.108\.104\.57/ });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Edit label for 91.108.104.57",
      }),
    );
    const input = screen.getByRole("textbox", {
      name: "Server label for 91.108.104.57",
    });
    fireEvent.change(input, { target: { value: "Do not save" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText("91.108.104.57 (Production)")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Edit label for 91.108.104.57",
      }),
    );
    const clearInput = screen.getByRole("textbox", {
      name: "Server label for 91.108.104.57",
    });
    fireEvent.change(clearInput, { target: { value: "   " } });
    fireEvent.keyDown(clearInput, { key: "Enter" });
    await waitFor(() =>
      expect(
        screen.queryByText("91.108.104.57 (Production)"),
      ).not.toBeInTheDocument(),
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/account/servers",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ connectionId: connection, label: "" }),
      }),
    );
  });

  it("keeps editing open and shows a standard save failure", async () => {
    let finishSave:
      | ((value: Response | PromiseLike<Response>) => void)
      | undefined;
    vi.mocked(fetch).mockImplementation((_input, init) => {
      if (init?.method !== "POST")
        return Promise.resolve(response(ready) as Response);
      return new Promise((resolve) => {
        finishSave = resolve;
      }) as Promise<Response>;
    });
    render(<ServerSwitchDropdown initialOpen />);
    await screen.findByRole("menuitem", { name: /91\.108\.104\.57/ });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Edit label for 91.108.104.57",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    finishSave?.({
      json: async () => ({
        success: false,
        error: { message: "Label service unavailable." },
      }),
    } as Response);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Label service unavailable.",
    );
    expect(
      screen.getByRole("textbox", {
        name: "Server label for 91.108.104.57",
      }),
    ).toBeVisible();
  });

  it("offers a new-tab Panelavo sign-in when label authorization is stale", async () => {
    vi.mocked(fetch).mockImplementation(async (_input, init) =>
      init?.method === "POST"
        ? ({
            json: async () => ({
              success: false,
              error: {
                message:
                  "Sign in with Panelavo again before editing labels.",
              },
            }),
          } as Response)
        : (response(ready) as Response),
    );
    render(<ServerSwitchDropdown initialOpen />);
    await screen.findByRole("menuitem", { name: /91\.108\.104\.57/ });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Edit label for 91.108.104.57",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const signIn = await screen.findByRole("link", {
      name: "Sign in with Panelavo",
    });
    expect(signIn).toHaveAttribute(
      "href",
      `/api/auth/panelavo/start?connection=${connection}`,
    );
    expect(signIn).toHaveAttribute("target", "_blank");
    expect(
      screen.getByRole("textbox", {
        name: "Server label for 91.108.104.57",
      }),
    ).toBeVisible();
  });

  it("lets users retry a failed list without leaving the panel", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(
      new Error("Server list unavailable."),
    );
    render(<ServerSwitchDropdown initialOpen />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Server list unavailable.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("menuitem", { name: /91\.108\.104\.57/ });
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
  });

  it("offers local profile linking when no Panelavo account is linked", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      response({ state: "link_required", servers: [] }) as Response,
    );
    render(<ServerSwitchDropdown initialOpen />);
    expect(
      await screen.findByRole("menuitem", { name: "Link Panelavo account" }),
    ).toHaveAttribute("href", "/profile");
  });
});
