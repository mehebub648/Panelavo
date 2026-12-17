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
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://plugin.example.com");
    const urls = pluginUrls(request("panel.example.com"));

    expect(urls).toMatchObject({
      origin: "https://panel.example.com",
      issuer: "https://panel.example.com/connect",
      resource: "https://panel.example.com/connect/openai/mcp",
    });
  });

  it("uses the configured HTTPS origin only for its canonical host", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://plugin.example.com");
    const alternateRequest = request("plugin.example.com");
    const urls = pluginUrls(alternateRequest);

    expect(urls).toMatchObject({
      origin: "https://plugin.example.com",
      issuer: "https://plugin.example.com/connect",
      resource: "https://plugin.example.com/connect/openai/mcp",
      registrationEndpoint: "https://plugin.example.com/connect/register",
    });
    expect(validateMcpRequestOrigin(alternateRequest, urls)).toBeUndefined();
  });

  it("rejects insecure, untrusted, and noncanonical alternate requests", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://plugin.example.com");

    expect(() => pluginUrls(request("plugin.example.com", "http"))).toThrow(
      /public HTTPS/,
    );
    expect(() => pluginUrls(request("plugin.example.com:8443"))).toThrow(
      /non-HTTPS port/,
    );
    expect(() => pluginUrls(request("attacker.example"))).toThrow(
      /unexpected host/,
    );
    expect(() => pluginUrls(request("plugin.example.com/"))).toThrow();
  });

  it("does not broaden the ordinary MCP host policy", () => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", "https://plugin.example.com");

    expect(() =>
      validateMcpRequestOrigin(request("plugin.example.com")),
    ).toThrow(/unexpected host/);
  });

  it.each([
    "http://plugin.example.com",
    "https://user:secret@plugin.example.com",
    "https://plugin.example.com/path",
    "https://plugin.example.com?mode=public",
    "https://plugin.example.com#public",
    "https://plugin.example.com:8443",
    "https://127.0.0.1",
    "https://localhost",
  ])("rejects malformed configured origin %s", (origin) => {
    vi.stubEnv("PANELAVO_PLUGIN_ORIGIN", origin);

    expect(() => pluginUrls(request("panel.example.com"))).toThrow(
      /PANELAVO_PLUGIN_ORIGIN/,
    );
  });
});
