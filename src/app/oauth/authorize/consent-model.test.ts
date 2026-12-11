import { describe, expect, it } from "vitest";
import {
  requestsServerAdministration,
  SERVER_ADMIN_CONSENT_DETAILS,
} from "./consent-model";

describe("OAuth consent disclosure", () => {
  it("keeps the access-only consent free of administration disclosure", () => {
    expect(requestsServerAdministration("panelavo:access")).toBe(false);
  });

  it("discloses administration only from the validated requested scope", () => {
    expect(
      requestsServerAdministration(
        "panelavo:access panelavo:server-admin",
      ),
    ).toBe(true);
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain(
      "Panelavo users",
    );
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain("panel settings");
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain("updates");
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain("VPN access");
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain("audit records");
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain(
      "separate approval",
    );
    expect(SERVER_ADMIN_CONSENT_DETAILS.join(" ")).toContain(
      "Passwords and MFA",
    );
  });
});
