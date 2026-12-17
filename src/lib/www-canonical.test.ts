import { describe, expect, it } from "vitest";
import {
  effectiveWwwCanonical,
  preferredHost,
  withNewPairPreferences,
} from "./www-canonical";

describe("www canonical preferences", () => {
  it("defaults a newly formed pair to the bare domain", () => {
    expect(
      withNewPairPreferences([], ["example.com", "www.example.com"], undefined),
    ).toEqual({ "example.com": "apex" });
  });

  it("also forms a pair when the bare domain joins an existing www alias", () => {
    expect(
      withNewPairPreferences(
        ["www.example.com"],
        ["www.example.com", "example.com"],
        undefined,
      ),
    ).toEqual({ "example.com": "apex" });
  });

  it("never replaces a stored preference or touches existing pairs", () => {
    const current = { "example.com": "www" as const };
    expect(
      withNewPairPreferences(
        ["example.com", "www.example.com", "old.test", "www.old.test"],
        ["example.com", "www.example.com", "old.test", "www.old.test", "a.test"],
        current,
      ),
    ).toBe(current);
  });

  it("keeps pairs saved before the default serving both addresses", () => {
    expect(
      effectiveWwwCanonical({
        aliases: ["a.test", "www.a.test", "b.test", "www.b.test"],
        wwwRedirects: ["b.test"],
      }),
    ).toEqual({ "a.test": "both", "b.test": "www" });
  });

  it("maps a host to the address its pair prefers", () => {
    const canonical = { "a.test": "apex" as const, "b.test": "www" as const };
    expect(preferredHost("www.a.test", canonical)).toBe("a.test");
    expect(preferredHost("b.test", canonical)).toBe("www.b.test");
    expect(preferredHost("c.test", canonical)).toBe("c.test");
  });
});
