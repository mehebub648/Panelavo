// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ServerIdentityCard } from "./server-identity";

afterEach(cleanup);

const server = {
  nickname: "Staging",
  ip: "203.0.113.10",
  address: "panel.203.0.113.10.example.com",
};

describe("current server identity", () => {
  it("names the server nickname, IP and address", () => {
    render(<ServerIdentityCard server={server} canEdit={false} />);
    const card = screen.getByRole("region", { name: "Current server" });
    expect(card).toHaveTextContent("Server nicknameStaging");
    expect(card).toHaveTextContent("Server IP203.0.113.10");
    expect(card).toHaveTextContent(
      "Server addresspanel.203.0.113.10.example.com",
    );
  });

  it("asks a Super Admin to set a missing nickname", () => {
    render(<ServerIdentityCard server={{ ...server, nickname: "" }} canEdit />);
    expect(
      screen.getByRole("link", { name: "Set a nickname" }),
    ).toHaveAttribute("href", "/settings#server-identity");
  });
});
