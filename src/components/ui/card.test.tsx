// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Bell } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { Badge } from "./badge";
import {
  Card,
  CardBody,
  CardHeader,
  CardSection,
  CollapsibleCard,
} from "./card";

afterEach(cleanup);

describe("Card", () => {
  it("renders a titled header with actions and merges classes", () => {
    render(
      <Card className="overflow-hidden" data-testid="card">
        <CardHeader
          icon={Bell}
          title="Notifications"
          description="Email and webhook delivery."
          actions={<Badge tone="success">on</Badge>}
        />
        <CardBody>Body</CardBody>
      </Card>,
    );
    expect(
      screen.getByRole("heading", { level: 3, name: "Notifications" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Email and webhook delivery.")).toBeInTheDocument();
    expect(screen.getByText("on")).toHaveClass("bg-emerald-50");
    expect(screen.getByTestId("card")).toHaveClass(
      "rounded-2xl",
      "overflow-hidden",
    );
  });

  it("renders as its child element when asChild is set", () => {
    render(
      <Card asChild>
        <section aria-label="Panel">Content</section>
      </Card>,
    );
    expect(screen.getByLabelText("Panel").tagName).toBe("SECTION");
    expect(screen.getByLabelText("Panel")).toHaveClass("shadow-card");
  });
});

describe("CollapsibleCard", () => {
  it("starts closed unless defaultOpen, and toggles from its header", () => {
    const { container } = render(
      <>
        <CollapsibleCard id="security" title="Security">
          <CardSection title="Sessions">Fields</CardSection>
        </CollapsibleCard>
        <CollapsibleCard id="updates" title="Updates" defaultOpen>
          Open body
        </CollapsibleCard>
      </>,
    );
    const security = container.querySelector<HTMLDetailsElement>("#security")!;
    const updates = container.querySelector<HTMLDetailsElement>("#updates")!;
    expect(security.open).toBe(false);
    expect(updates.open).toBe(true);
    fireEvent.click(screen.getByText("Security"));
    expect(security.open).toBe(true);
    expect(
      screen.getByRole("heading", { level: 4, name: "Sessions" }),
    ).toBeInTheDocument();
  });
});
