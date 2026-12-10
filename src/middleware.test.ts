import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { signCloudInterfaceCookie } from "@/lib/cloud-interface-cookie";
import { middleware } from "./middleware";

const secret = "middleware-test-secret-that-is-long-enough";
const originalSecret = process.env.SESSION_SECRET;

beforeEach(() => {
  process.env.SESSION_SECRET = secret;
});

afterEach(() => {
  if (originalSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSecret;
});

describe("cloud interface framing", () => {
  it("keeps ordinary pages unavailable to parent frames", async () => {
    const response = await middleware(
      new NextRequest("https://server.example/sites"),
    );

    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
  });

  it("permits only the fixed cloud parent for a valid context", async () => {
    const token = await signCloudInterfaceCookie(
      "context-one",
      Date.now() + 60_000,
      secret,
    );
    const response = await middleware(
      new NextRequest("https://server.example/sites", {
        headers: {
          cookie: `__Host-panelavo_cloud_context=${token}`,
        },
      }),
    );

    expect(response.headers.get("x-frame-options")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://panelavo.cloud",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("does not relax framing for a forged context cookie", async () => {
    const response = await middleware(
      new NextRequest("https://server.example/sites", {
        headers: {
          cookie: "__Host-panelavo_cloud_context=v1.forged.forged",
        },
      }),
    );

    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
  });

  it("allows the one-use launch route to load in the fixed parent", async () => {
    const response = await middleware(
      new NextRequest("https://server.example/cloud-interface/start?ticket=one"),
    );

    expect(response.headers.get("x-frame-options")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://panelavo.cloud",
    );
  });

  it("shows the approval fallback in the fixed parent when cookies are blocked", async () => {
    const response = await middleware(
      new NextRequest("https://server.example/cloud-interface/approve"),
    );

    expect(response.headers.get("x-frame-options")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://panelavo.cloud",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
