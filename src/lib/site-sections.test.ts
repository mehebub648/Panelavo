import { describe, expect, it } from "vitest";
import {
  SERVICE_SECTIONS,
  SITE_SECTION_GROUPS,
  SITE_SECTION_LABELS,
  SITE_SECTIONS,
} from "./site-sections";

describe("website workspace sections", () => {
  it("opens on the Overview and puts every section in exactly one group", () => {
    const grouped = SITE_SECTION_GROUPS.flatMap((group) => group.sections);
    expect(grouped[0]).toBe("overview");
    expect(grouped.filter((page) => page !== "overview").sort()).toEqual(
      [...SITE_SECTIONS].sort(),
    );
    expect(new Set(grouped).size).toBe(grouped.length);
    for (const page of grouped) expect(SITE_SECTION_LABELS[page]).toBeTruthy();
  });

  it("leaves project endpoints a group to land on for each section", () => {
    const endpointGroups = SITE_SECTION_GROUPS.filter((group) =>
      group.sections.some((section) => SERVICE_SECTIONS.has(section)),
    ).map((group) => group.id);
    expect(endpointGroups).toEqual(["overview", "domains", "advanced"]);
  });
});
