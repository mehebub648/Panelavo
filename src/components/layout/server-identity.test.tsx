// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ServerIdentityBar } from "./server-identity";

afterEach(cleanup);

const server = {
  nickname: "Server 2",
  ip: "203.0.113.10",
  location: "Mumbai, Maharashtra, India",
  locationEstimated: true,
};

describe("current server identity", () => {
  it("names the server nickname and physical location, keeping the IP for hover", () => {
    render(<ServerIdentityBar server={server} canEdit={false} />);
    const bar = screen.getByRole("region", { name: "Current server" });
    expect(bar).toHaveTextContent("Server nickname: Server 2");
    expect(bar).not.toHaveTextContent("203.0.113.10");
    expect(bar).toHaveAttribute("title", "Server IP 203.0.113.10");
    expect(bar).toHaveTextContent(
      "Location: Mumbai, Maharashtra, India (estimated from its IP address)",
    );
    expect(
      screen.queryByRole("link", { name: "Edit server identity" }),
    ).toBeNull();
  });

  it("asks a Super Admin to set a missing nickname and hides an unknown location", () => {
    render(
      <ServerIdentityBar
        server={{ ...server, nickname: "", location: "" }}
        canEdit
      />,
    );
    expect(
      screen.getByRole("link", { name: "Set a nickname" }),
    ).toHaveAttribute("href", "/settings#server-identity");
    expect(screen.queryByText(/Location:/)).toBeNull();
    expect(
      screen.getByRole("region", { name: "Current server" }),
    ).toHaveTextContent("Server IP: 203.0.113.10");
  });

  it("links a Super Admin to edit a named server", () => {
    render(<ServerIdentityBar server={server} canEdit />);
    expect(
      screen.getByRole("link", { name: "Edit server identity" }),
    ).toHaveAttribute("href", "/settings#server-identity");
  });
});
