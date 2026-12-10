// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiteList } from "./site-list";

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  replace.mockReset();
});

describe("website list domains", () => {
  it("copies the customer-facing domain shown in the row", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          success: true,
          data: {
            sites: [
              {
                id: "1",
                domain: "site-20000.192.0.2.1.sslip.io",
                url: "https://customer.example",
                type: "static",
                rootDirectory: "customer.example",
                siteUser: "site-20000",
                status: "active",
                meta: { aliases: ["customer.example"] },
              },
            ],
          },
        }),
      }),
    );
    render(
      <SiteList
        user={{ id: "user-1", username: "reader", canCreateSites: false }}
      />,
    );

    expect(await screen.findAllByText("customer.example")).not.toHaveLength(0);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Copy customer.example" })[0],
    );
    expect(writeText).toHaveBeenCalledWith("customer.example");
  });
});
