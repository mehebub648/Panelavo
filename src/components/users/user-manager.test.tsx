// @vitest-environment jsdom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserManager, UserModal } from "./user-manager";

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  vi.unstubAllGlobals();
});

describe("pending invitations", () => {
  it("revokes an unused link and removes it from the list", async () => {
    const request = vi.fn().mockResolvedValue({
      json: async () => ({ success: true, data: { invitations: [] } }),
    });
    vi.stubGlobal("fetch", request);
    render(
      <UserManager
        initialUsers={[]}
        sites={[]}
        initialInvitations={[
          {
            id: "11111111-1111-4111-8111-111111111111",
            username: "invited-user",
            email: "invited@example.test",
            role: "user",
            invitedBy: "admin",
            createdAt: "2026-10-18T00:00:00.000Z",
            expiresAt: "2026-10-19T00:00:00.000Z",
            state: "pending",
          },
        ]}
      />,
    );

    expect(screen.getByText("Pending invitations")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

    await waitFor(() =>
      expect(screen.queryByText("Pending invitations")).toBeNull(),
    );
    expect(request).toHaveBeenCalledWith(
      "/api/users",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining("revoke-invitation"),
      }),
    );
  });
});

describe("UserModal", () => {
  it("is a centered modal with focus, Escape, and scroll locking", () => {
    const close = vi.fn();
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const { unmount } = render(
      <UserModal title="Edit user" close={close}>
        <button>Save</button>
      </UserModal>,
    );
    expect(
      screen
        .getByRole("dialog", { name: "Edit user" })
        .classList.contains("rounded-2xl"),
    ).toBe(true);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Close dialog" }),
    );
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);
    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("closes from the backdrop but not dialog content", () => {
    const close = vi.fn();
    render(
      <UserModal title="Create user" close={close}>
        <button>Inside</button>
      </UserModal>,
    );
    fireEvent.mouseDown(screen.getByRole("button", { name: "Inside" }));
    expect(close).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    fireEvent.mouseDown(dialog.parentElement!);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
