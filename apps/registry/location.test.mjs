import test from "node:test";
import assert from "node:assert/strict";
import { createRegionLookup, formatRegion, isPublicIp } from "./location.mjs";

test("location records accept public IPv4 and IPv6 without internal addresses", () => {
  for (const ip of ["91.108.104.57", "8.8.8.8", "2001:4860:4860::8888"]) assert.equal(isPublicIp(ip), true);
  for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "100.64.0.1", "203.0.113.4", "::1", "fc00::1", "2001:db8::1", "2001:4860::1%eth0", "not-an-ip", [], null]) assert.equal(isPublicIp(ip), false);
});

test("region formatting uses named geographic fields and tolerates missing data", () => {
  assert.equal(formatRegion({ city: { names: { en: "Manchester" } }, subdivisions: [{ names: { en: "England" } }], country: { names: { en: "United Kingdom" } } }), "Manchester, England, United Kingdom");
  assert.equal(formatRegion({ city: { names: { en: "Singapore" } }, country: { names: { en: "Singapore" } } }), "Singapore");
  assert.equal(formatRegion(null), null);
});

test("missing offline database leaves region unknown without network requests", async () => {
  const lookup = await createRegionLookup(new URL("./missing-test-region-database.mmdb", import.meta.url).pathname);
  assert.equal(lookup("8.8.8.8"), null);
});
