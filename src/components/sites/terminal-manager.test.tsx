// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalManager } from "./terminal-manager";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Terminal uncertain outcomes", () => {
  it("retains the command and blocks a blind retry after an interrupted response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => Promise.reject(new SyntaxError("HTML response")),
      }),
    );
    render(
      <TerminalManager
        domain="example.test"
        initialData={{
          user: "site-20000",
          home: "/home/site-20000",
          root: "/home/site-20000/htdocs/example.test",
          host: "192.0.2.1",
        }}
        canWrite
      />,
    );
    const input = screen.getByLabelText("Terminal command");
    fireEvent.change(input, { target: { value: "npm run migrate" } });
    fireEvent.submit(input.closest("form")!);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Check the command result before continuing",
    );
    expect(input).toHaveValue("npm run migrate");
    expect(input).toBeDisabled();
    expect(screen.getByRole("log")).toHaveTextContent("outcome unknown");
    expect(screen.getByRole("log")).toHaveTextContent("npm run migrate");
  });
});
