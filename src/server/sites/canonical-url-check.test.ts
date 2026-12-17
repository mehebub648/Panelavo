import { describe, expect, it } from "vitest";
import {
  systemDomainReferences,
  systemDomainUrlWarning,
} from "./canonical-url-check";

const system = "site-21000.203.0.113.10.example.net";

describe("canonical URL check", () => {
  it("finds canonical and og:url tags that name the system domain", () => {
    const html = `<head>
      <link href="https://${system}/" rel="canonical">
      <meta property='og:url' content='https://${system}/?a=1&amp;b=2'>
      <meta property="og:title" content="https://${system}/">
      <link rel="alternate" href="https://${system}/feed">
    </head>`;
    expect(systemDomainReferences(html, system)).toEqual([
      { kind: "canonical", url: `https://${system}/` },
      { kind: "og:url", url: `https://${system}/?a=1&amp;b=2` },
    ]);
  });

  it("ignores tags that already use the customer domain", () => {
    const html = `<link rel="canonical" href="https://example.com/"><meta name="og:url" content="https://example.com/">`;
    expect(systemDomainReferences(html, system)).toEqual([]);
  });

  it("warns with the preferred address and stays quiet when the page is unavailable", async () => {
    const page = `<link rel="canonical" href="https://${system}/">`;
    const warning = await systemDomainUrlWarning(
      "example.com",
      system,
      async () => page,
    );
    expect(warning).toContain(`https://example.com/ still announces`);
    expect(warning).toContain("canonical URL");
    expect(
      await systemDomainUrlWarning("example.com", system, async () => null),
    ).toBeNull();
    expect(
      await systemDomainUrlWarning("example.com", system, async () => {
        throw new Error("down");
      }),
    ).toBeNull();
  });
});
