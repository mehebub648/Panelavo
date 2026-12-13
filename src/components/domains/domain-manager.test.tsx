// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainManager } from "./domain-manager";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Cloudflare DNS page", () => {
  it("shows only a loading state until it knows whether an account is connected", async () => {
    let finish: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (finish = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        await ready;
        return {
          json: async () => ({
            success: true,
            data: url.includes("credentials")
              ? { credentials: [] }
              : { zones: [] },
          }),
        };
      }),
    );
    render(<DomainManager />);
    expect(screen.getByText("Loading Cloudflare accounts...")).toBeVisible();
    expect(screen.queryByText("Your Domains")).toBeNull();
    expect(screen.queryByText("Connect your Cloudflare account")).toBeNull();
    finish();
    expect(
      await screen.findByText("Connect your Cloudflare account"),
    ).toBeVisible();
    expect(screen.queryByText("Your Domains")).toBeNull();
  });
});
