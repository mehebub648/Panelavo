// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiTokenManager } from "./api-token-manager";

afterEach(cleanup);

describe("API token expiry policy", () => {
  it("does not offer a non-expiring write token", () => {
    render(<ApiTokenManager initialTokens={[]} />);
    const expiry = screen.getByLabelText("Expires") as HTMLSelectElement;
    fireEvent.change(expiry, { target: { value: "never" } });
    expect(expiry.value).toBe("never");

    fireEvent.click(
      screen.getByLabelText(
        "Allow site changes and deployments (read access is always included)",
      ),
    );

    expect(expiry.value).toBe("90");
    expect(screen.queryByRole("option", { name: "Never" })).toBeNull();
    expect(screen.getByText("Write tokens always expire.")).toBeTruthy();
  });
});
