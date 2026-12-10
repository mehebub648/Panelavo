import { afterEach, describe, expect, it, vi } from "vitest";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { getPanelMetadata } from "./branding";

vi.mock("@/server/sites/panel-self", () => ({ getPanelPublicDomain: vi.fn() }));
const originalName = process.env.NEXT_PUBLIC_APP_NAME;
afterEach(() => {
  if (originalName === undefined) delete process.env.NEXT_PUBLIC_APP_NAME;
  else process.env.NEXT_PUBLIC_APP_NAME = originalName;
});

describe("panel branding metadata", () => {
  it("uses the live verified panel domain, including after an address change", () => {
    vi.mocked(getPanelPublicDomain).mockReturnValue("panel.example.com");
    expect(getPanelMetadata().metadataBase?.origin).toBe("https://panel.example.com");
    vi.mocked(getPanelPublicDomain).mockReturnValue("new-panel.example.com");
    expect(getPanelMetadata().metadataBase?.origin).toBe("https://new-panel.example.com");
  });

  it("keeps private panel names out of previews and disables indexing", () => {
    process.env.NEXT_PUBLIC_APP_NAME = "Private client name";
    const metadata = getPanelMetadata();
    expect(metadata.applicationName).toBe("Private client name");
    expect(JSON.stringify(metadata.openGraph)).not.toContain("Private client name");
    expect(JSON.stringify(metadata.twitter)).not.toContain("Private client name");
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.openGraph).toMatchObject({ images: [{ width: 1200, height: 630 }] });
  });

  it("uses a local development origin when no panel address is configured", () => {
    vi.mocked(getPanelPublicDomain).mockReturnValue(null);
    expect(getPanelMetadata().metadataBase?.origin).toBe("http://localhost:10443");
  });
});
