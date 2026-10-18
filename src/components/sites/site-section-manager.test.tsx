// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiteSectionManager } from "./site-section-manager";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(cleanup);

const inactiveCertificate = {
  id: "certificate-1",
  type: "lets-encrypt",
  domains: ["old.example.test"],
  expiresAt: "2027-01-01T00:00:00Z",
  default: false,
};

describe("certificate display", () => {
  it("shows active certificates before collapsed history without mutation controls", () => {
    render(
      <SiteSectionManager
        domain="site.example.test"
        section="certificates"
        displayOnly
        initialData={{
          items: [
            inactiveCertificate,
            {
              ...inactiveCertificate,
              id: "certificate-2",
              domains: ["active.example.test"],
              default: true,
            },
          ],
        }}
      />,
    );

    const active = screen.getByText("active.example.test");
    const history = screen.getByText("Certificate history (1)");
    expect(active).toBeVisible();
    expect(screen.getByText("Active")).toBeVisible();
    expect(history.closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("old.example.test")).not.toBeVisible();
    expect(
      active.compareDocumentPosition(history) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(history);
    expect(screen.getByText("old.example.test")).toBeVisible();
    expect(screen.getByText("Inactive")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Issue certificate" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Activate" }),
    ).not.toBeInTheDocument();
  });

  it("reports when no trusted certificate is active while retaining inactive history", () => {
    render(
      <SiteSectionManager
        domain="site.example.test"
        section="certificates"
        displayOnly
        initialData={{ items: [inactiveCertificate] }}
      />,
    );
    expect(screen.getByText("No active certificate.")).toBeVisible();
    expect(screen.getByText("Certificate history (1)")).toBeVisible();
    expect(screen.getByText("old.example.test")).not.toBeVisible();
  });

  it("does not present self-signed placeholders as active certificates or history", () => {
    render(
      <SiteSectionManager
        domain="site.example.test"
        section="certificates"
        displayOnly
        initialData={{
          items: [{ ...inactiveCertificate, type: "1", default: true }],
        }}
      />,
    );
    expect(screen.getByText("No certificates installed")).toBeVisible();
    expect(screen.queryByText(/Certificate history/)).not.toBeInTheDocument();
    expect(screen.queryByText("Active")).not.toBeInTheDocument();
  });

  it("preserves the separate certificate administration controls", () => {
    render(
      <SiteSectionManager
        domain="site.example.test"
        section="certificates"
        initialData={{ items: [inactiveCertificate] }}
      />,
    );
    expect(screen.getByText("old.example.test")).toBeVisible();
    expect(screen.getByRole("button", { name: "Activate" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Issue certificate" }),
    ).toBeVisible();
  });
});
