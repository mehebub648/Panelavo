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
import { toast } from "sonner";
import { FileManager } from "./file-manager";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@/components/ui/code-editor", () => ({
  CodeEditor: ({
    value,
    onChange,
    ariaLabel,
  }: {
    value: string;
    onChange: (value: string) => void;
    ariaLabel: string;
  }) => (
    <textarea
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
  languageForFile: () => "text",
}));

const initialData = {
  path: "/home/demo/htdocs/example.test",
  relativePath: "",
  items: [
    {
      name: "settings.txt",
      type: "file" as const,
      size: 12,
      modified: "2026-10-18T00:00:00Z",
      permissions: "0644",
    },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function response(data: unknown = initialData, success = true) {
  return {
    status: 200,
    json: async () =>
      success
        ? { success, data }
        : { success, error: { message: "Injected failure" } },
  };
}

describe("File Manager safety", () => {
  it("keeps read-only users in a non-interactive folder snapshot", () => {
    render(
      <FileManager
        domain="example.test"
        initialData={initialData}
        canWrite={false}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Upload" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "New file" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Read-only access shows this folder snapshot/),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Open" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Refresh" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Actions for settings.txt" }),
    ).not.toBeInTheDocument();
  });

  it("reports succeeded, failed and skipped uploads separately and keeps failed names retryable", async () => {
    class Reader {
      result: string | null = null;
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      onabort: null | (() => void) = null;
      readAsDataURL(file: File) {
        if (file.name === "unreadable.txt") this.onerror?.();
        else {
          this.result = "data:text/plain;base64,b2s=";
          this.onload?.();
        }
      }
    }
    vi.stubGlobal("FileReader", Reader);
    const fetchMock = vi.fn(async (_url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body ?? "{}"));
      return response(body.action === "list" ? initialData : undefined);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(
      <FileManager domain="example.test" initialData={initialData} canWrite />,
    );
    const good = new File(["ok"], "good.txt");
    const unreadable = new File(["bad"], "unreadable.txt");
    const oversized = new File(["large"], "large.zip");
    Object.defineProperty(oversized, "size", { value: 64 * 1024 * 1024 + 1 });

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [good, unreadable, oversized] },
    });

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        "1 uploaded, 1 failed, 1 skipped",
      ),
    );
    expect(screen.getByText(/unreadable\.txt:/)).toBeVisible();
    expect(screen.getByText(/large\.zip:/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry failed" })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps dirty editor content after failed save and confirms every close path", async () => {
    const fetchMock = vi.fn(async (_url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body ?? "{}"));
      if (body.action === "read") return response({ content: "original" });
      if (body.action === "save-file") return response(undefined, false);
      return response();
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <FileManager domain="example.test" initialData={initialData} canWrite />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const editor = await screen.findByRole("textbox", {
      name: "Edit settings.txt",
    });
    fireEvent.change(editor, { target: { value: "changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Injected failure"),
    );
    expect(
      screen.getByRole("textbox", { name: "Edit settings.txt" }),
    ).toHaveValue("changed");

    fireEvent.click(screen.getByRole("button", { name: "Close file dialog" }));
    const discard = screen.getByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(within(discard).getByRole("button", { name: "Cancel" }));
    expect(
      screen.getByRole("textbox", { name: "Edit settings.txt" }),
    ).toHaveValue("changed");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Discard unsaved changes?" }),
      ).getByRole("button", { name: "Cancel" }),
    );
    const editorDialog = screen.getByRole("dialog", {
      name: "Edit settings.txt",
    });
    fireEvent.mouseDown(editorDialog);
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Discard unsaved changes?" }),
      ).getByRole("button", { name: "Cancel" }),
    );
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.keyDown(
      screen.getByRole("dialog", { name: "Edit settings.txt" }),
      { key: "Escape" },
    );
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Discard unsaved changes?" }),
      ).getByRole("button", { name: "Confirm" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Edit settings.txt" }),
    ).not.toBeInTheDocument();
  });

  it("provides keyboard-reachable Open and Actions controls and returns focus", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ content: "original" })),
    );
    render(
      <FileManager domain="example.test" initialData={initialData} canWrite />,
    );
    const open = screen.getByRole("button", { name: "Open" });
    const actions = screen.getByRole("button", {
      name: "Actions for settings.txt",
    });
    expect(open).toBeVisible();
    expect(actions).toBeVisible();
    open.focus();
    fireEvent.click(open);
    await screen.findByRole("dialog", { name: "Edit settings.txt" });
    fireEvent.click(screen.getByRole("button", { name: "Close file dialog" }));
    await waitFor(() => expect(open).toHaveFocus());
    fireEvent.click(actions);
    expect(
      screen.getAllByRole("button", { name: "Open" }).length,
    ).toBeGreaterThan(1);
  });

  it("uses the connected server API base for remote file operations", async () => {
    const fetchMock = vi.fn(async () => response({ content: "remote" }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <FileManager
        domain="example.test"
        initialData={initialData}
        canWrite
        apiBase="/api/fleet/servers/server-1/proxy"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog", { name: "Edit settings.txt" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/servers/server-1/proxy/api/sites/example.test/sections/file-manager",
      expect.any(Object),
    );
  });

  it("confirms a dirty same-origin route change and continues the original link after discard", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ content: "original" })),
    );
    const continued = vi.fn((event: React.MouseEvent) =>
      event.preventDefault(),
    );
    const hashContinued = vi.fn((event: React.MouseEvent) =>
      event.preventDefault(),
    );
    render(
      <div>
        <a href="/another-page" onClick={continued}>
          Other page
        </a>
        <a href="#section" onClick={hashContinued}>
          Same-page section
        </a>
        <FileManager domain="example.test" initialData={initialData} canWrite />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const editor = await screen.findByRole("textbox", {
      name: "Edit settings.txt",
    });
    fireEvent.change(editor, { target: { value: "changed" } });

    fireEvent.click(screen.getByRole("link", { name: "Same-page section" }));
    expect(hashContinued).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
    ).not.toBeInTheDocument();

    expect(
      fireEvent.click(screen.getByRole("link", { name: "Other page" })),
    ).toBe(false);
    expect(continued).not.toHaveBeenCalled();
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Discard unsaved changes?" }),
      ).getByRole("button", { name: "Confirm" }),
    );
    expect(continued).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("dialog", { name: "Edit settings.txt" }),
    ).not.toBeInTheDocument();
  });
});
