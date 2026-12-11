import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateMcpRequestOrigin } from "@/server/mcp/handler";
import { pluginUrls } from "./config";

function request(host: string, protocol = "https") {
  return new Request(`https://${host}/connect/openai/mcp`, {
    headers: {
      host,
      "x-forwarded-proto": protocol,
    },
  });
}

describe("hosted plugin public URLs", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PANEL_SELF_DOMAIN", "panel.example.com");
    vi.stubEnv("PANELAVO_PLUGIN_ENABLED", "1");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("preserves the panel origin for existing plugin connections", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://connect.panelavo.cloud");
    const urls = pluginUrls(request("panel.example.com"));

    expect(urls).toMatchObject({
      origin: "https://panel.example.com",
      issuer: "https://panel.example.com/connect",
      resource: "https://panel.example.com/connect/openai/mcp",
    });
  });

  it("uses the configured HTTPS origin only for its canonical host", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://connect.panelavo.cloud");
    const alternateRequest = request("connect.panelavo.cloud");
    const urls = pluginUrls(alternateRequest);

    expect(urls).toMatchObject({
      origin: "https://connect.panelavo.cloud",
      issuer: "https://connect.panelavo.cloud/connect",
      resource: "https://connect.panelavo.cloud/connect/openai/mcp",
      registrationEndpoint: "https://connect.panelavo.cloud/connect/register",
    });
    expect(validateMcpRequestOrigin(alternateRequest, urls)).toBeUndefined();
  });

  it("rejects insecure, untrusted, and noncanonical alternate requests", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://connect.panelavo.cloud");

    expect(() => pluginUrls(request("connect.panelavo.cloud", "http"))).toThrow(
      /public HTTPS/,
    );
    expect(() => pluginUrls(request("connect.panelavo.cloud:8443"))).toThrow(
      /non-HTTPS port/,
    );
    expect(() => pluginUrls(request("attacker.example"))).toThrow(
      /unexpected host/,
    );
    expect(() => pluginUrls(request("connect.panelavo.cloud/"))).toThrow();
  });

  it("does not broaden the ordinary MCP host policy", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://connect.panelavo.cloud");

    expect(() =>
      validateMcpRequestOrigin(request("connect.panelavo.cloud")),
    ).toThrow(/unexpected host/);
  });

  it.each([
    "http://connect.panelavo.cloud",
    "https://user:secret@connect.panelavo.cloud",
    "https://connect.panelavo.cloud/path",
    "https://connect.panelavo.cloud?mode=public",
    "https://connect.panelavo.cloud#public",
    "https://connect.panelavo.cloud:8443",
    "https://127.0.0.1",
    "https://localhost",
  ])("rejects malformed configured origin %s", (origin) => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", origin);

    expect(() => pluginUrls(request("panel.example.com"))).toThrow(
      /PANELAVO_PLUGIN_ORIGIN/,
    );
  });
});
