// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ServerIdentityCard } from "./server-identity";

afterEach(cleanup);

const server = {
  nickname: "Server 2",
  ip: "203.0.113.10",
  location: "Mumbai, Maharashtra, India",
  locationEstimated: true,
};

describe("current server identity", () => {
  it("names the server nickname, IP and physical location", () => {
    render(<ServerIdentityCard server={server} canEdit={false} />);
    const card = screen.getByRole("region", { name: "Current server" });
    expect(card).toHaveTextContent("Server nicknameServer 2");
    expect(card).toHaveTextContent("Server IP203.0.113.10");
    expect(card).toHaveTextContent(
      "LocationMumbai, Maharashtra, India (estimated from its IP address)",
    );
    expect(
      screen.queryByRole("link", { name: "Edit server identity" }),
    ).toBeNull();
  });

  it("asks a Super Admin to set a missing nickname and hides an unknown location", () => {
    render(
      <ServerIdentityCard
        server={{ ...server, nickname: "", location: "" }}
        canEdit
      />,
    );
    expect(
      screen.getByRole("link", { name: "Set a nickname" }),
    ).toHaveAttribute("href", "/settings#server-identity");
    expect(screen.queryByText("Location")).toBeNull();
  });

  it("links a Super Admin to edit a named server", () => {
    render(<ServerIdentityCard server={server} canEdit />);
    expect(
      screen.getByRole("link", { name: "Edit server identity" }),
    ).toHaveAttribute("href", "/settings#server-identity");
  });
});
