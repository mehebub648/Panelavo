// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Cloud } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { EmptyState } from "./empty-state";
import { PageHeader } from "./page-header";

afterEach(cleanup);

describe("PageHeader", () => {
  it("renders the title as the section heading with description and actions", () => {
    render(
      <PageHeader
        title="Backups"
        description="Snapshots of files and databases."
        actions={<button>Create backup</button>}
      />,
    );
    expect(
      screen.getByRole("heading", { level: 2, name: "Backups" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Snapshots of files and databases."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create backup" }),
    ).toBeInTheDocument();
  });
});

describe("EmptyState", () => {
  it("renders a short message on its own", () => {
    render(<EmptyState title="No certificates installed" />);
    expect(screen.getByText("No certificates installed")).toHaveClass(
      "text-slate-500",
    );
  });

  it("renders an icon, description and action for larger placeholders", () => {
    render(
      <EmptyState
        icon={Cloud}
        title="Connect your Cloudflare account"
        description="Use an API token with DNS edit permission."
        action={<button>Connect Cloudflare</button>}
      />,
    );
    expect(screen.getByText("Connect your Cloudflare account")).toHaveClass(
      "font-semibold",
    );
    expect(
      screen.getByRole("button", { name: "Connect Cloudflare" }),
    ).toBeInTheDocument();
  });
});
