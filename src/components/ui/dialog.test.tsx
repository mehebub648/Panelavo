// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "./dialog";

afterEach(cleanup);

describe("Dialog", () => {
  it("is labelled by its title, traps focus and closes on Escape", () => {
    const onClose = vi.fn();
    render(
      <Dialog
        title="Create backup"
        description="Choose what to include."
        onClose={onClose}
        footer={<button>Save</button>}
      >
        <input aria-label="Note" />
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Create backup" });
    expect(dialog).toHaveAccessibleDescription("Choose what to include.");
    expect(screen.getByRole("button", { name: "Close dialog" })).toHaveFocus();
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(screen.getByRole("button", { name: "Close dialog" })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on backdrop click but not on clicks inside", () => {
    const onClose = vi.fn();
    render(
      <Dialog title="Edit" onClose={onClose}>
        <p>Body</p>
      </Dialog>,
    );
    fireEvent.mouseDown(screen.getByText("Body"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("cannot be dismissed while busy and locks page scrolling while open", () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <Dialog title="Saving" busy onClose={onClose}>
        <p>Body</p>
      </Dialog>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    unmount();
    expect(document.body.style.overflow).toBe("");
  });
});
