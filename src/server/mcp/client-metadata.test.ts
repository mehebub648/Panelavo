import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPanelUser } from "@/types/cloudpanel";

const network = vi.hoisted(() => ({ getPublicJson: vi.fn() }));
vi.mock("@/server/network/public-origin", () => network);
vi.mock("@/server/cloudpanel", () => ({ getCloudPanelClient: vi.fn() }));
vi.mock("@/server/security/log", () => ({ audit: vi.fn() }));
vi.mock("@/server/security/request", () => ({ rateLimit: vi.fn() }));

import {
  clearClientMetadataCacheForTests,
  isMetadataClientId,
  parseClientMetadata,
} from "./client-metadata";
import {
  clearMcpOAuthStoreForTests,
  completeMcpAuthorization,
  createMcpConsent,
  exchangeMcpOAuthToken,
  listMcpConnections,
  mcpAuthorizationErrorRedirect,
  validateMcpAuthorizationRequest,
} from "./oauth";
import type { McpPublicUrls } from "./public-url";

const urls = {
  origin: "https://panel.example.com",
  issuer: "https://panel.example.com",
  resource: "https://panel.example.com/mcp",
} as McpPublicUrls;
const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const CODEX = "https://chatgpt.com/oauth/codex/client.json";
// Trimmed copies of the documents these apps published on 2026-12-17.
const codex = {
  client_id: CODEX,
  client_name: "Codex",
  redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
};
const chatgpt = {
  client_id: "https://chatgpt.com/oauth/client.json",
  client_name: "ChatGPT",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: ["authorization_code", "refresh_token", "urn:x"],
  response_types: ["code"],
  jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};
const admin = {
  id: "7",
  username: "owner",
  panelRole: "super-admin",
  canCreateSites: true,
} as CloudPanelUser;

describe("AI app identity documents", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "client-metadata-"));
    process.env.PANEL_DATA_DIR = directory;
    process.env.SESSION_SECRET = "s".repeat(64);
    clearClientMetadataCacheForTests();
    await clearMcpOAuthStoreForTests();
    network.getPublicJson.mockReset().mockResolvedValue({
      body: codex,
      cacheControl: "public, max-age=3600",
    });
  });
  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    delete process.env.SESSION_SECRET;
    await rm(directory, { recursive: true, force: true });
  });

  const params = (overrides: Record<string, string> = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: CODEX,
      redirect_uri: "http://127.0.0.1:49152/callback",
      scope: "panelavo:access",
      resource: urls.resource,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "opaque",
      ...overrides,
    });

  async function connect(administration = false, user = admin) {
    const request = await validateMcpAuthorizationRequest(params(), urls);
    const consent = await createMcpConsent(request, user);
    const location = new URL(
      await completeMcpAuthorization(
        consent.token,
        "approve",
        user,
        administration,
      ),
    );
    const tokens = await exchangeMcpOAuthToken(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CODEX,
        code: location.searchParams.get("code")!,
        redirect_uri: "http://127.0.0.1:49152/callback",
        code_verifier: verifier,
        resource: urls.resource,
        scope: "panelavo:access",
      }),
      urls,
    );
    return { consent, location, tokens };
  }

  it.each([
    "http://app.example/client.json",
    "https://app.example/",
    "https://app.example/a/../client.json",
    "https://user@app.example/client.json",
    "https://app.example:8443/client.json",
    "https://app.example/client.json?x=1",
    "https://app.example/client.json#x",
    "https://127.0.0.1/client.json",
    "https://localhost/client.json",
    "pnl_client_123",
  ])("does not treat %s as an identity address", (value) => {
    expect(isMetadataClientId(value)).toBe(false);
  });

  it("accepts ChatGPT, which lists a public client as its alternative", () => {
    expect(
      parseClientMetadata(chatgpt.client_id, chatgpt, () => true).clientName,
    ).toBe("ChatGPT");
  });

  it.each([
    { client_id: "https://other.example/client.json" },
    { client_secret: "secret" },
    { token_endpoint_auth_method: "client_secret_post" },
    { grant_types: ["client_credentials"] },
    { response_types: ["token"] },
    { redirect_uris: [] },
    { client_name: undefined },
  ])("rejects an unusable document %j", (change) => {
    expect(() =>
      parseClientMetadata(CODEX, { ...codex, ...change }, () => true),
    ).toThrow(/identity document cannot be used/);
  });

  it("signs in on any local port, names the issuer, and keeps each computer connected", async () => {
    const first = await connect();
    expect(first.consent).toMatchObject({
      clientName: "Codex",
      clientHost: "chatgpt.com",
      localApp: true,
    });
    expect(first.location.searchParams.get("iss")).toBe(urls.issuer);
    expect(first.location.port).toBe("49152");
    expect(first.tokens.scope).toBe("panelavo:access");
    await connect();
    // Both computers stay connected although they share one client_id.
    expect(await listMcpConnections(admin.id, admin.username)).toHaveLength(2);
    // The document is fetched once and then reused.
    expect(network.getPublicJson).toHaveBeenCalledOnce();
  });

  it("keeps only the ten most recent grants of one app", async () => {
    for (let index = 0; index < 12; index++) await connect();
    expect(await listMcpConnections(admin.id, admin.username)).toHaveLength(10);
  });

  it("adds administration only when a Super Admin ticks it", async () => {
    expect((await connect()).tokens.scope).toBe("panelavo:access");
    expect((await connect(true)).tokens.scope).toBe(
      "panelavo:access panelavo:server-admin",
    );
    const user = { ...admin, id: "8", panelRole: "admin" } as CloudPanelUser;
    expect((await connect(true, user)).tokens.scope).toBe("panelavo:access");
  });

  it("never redirects to an address the document does not list", async () => {
    for (const redirect_uri of [
      "http://127.0.0.1:49152/other",
      "https://evil.example/callback",
      "http://127.0.0.2:49152/callback",
    ]) {
      const error = await validateMcpAuthorizationRequest(
        params({ redirect_uri }),
        urls,
      ).catch((reason) => reason);
      expect(error).toMatchObject({ code: "invalid_request" });
      expect(mcpAuthorizationErrorRedirect(error)).toBeUndefined();
    }
  });

  it("does not cache or redirect after a failed lookup", async () => {
    network.getPublicJson.mockRejectedValueOnce(new Error("socket detail"));
    const error = await validateMcpAuthorizationRequest(params(), urls).catch(
      (reason) => reason,
    );
    expect(error).toMatchObject({ code: "invalid_client" });
    expect(error.message).not.toContain("socket detail");
    expect(mcpAuthorizationErrorRedirect(error)).toBeUndefined();
    await expect(
      validateMcpAuthorizationRequest(params(), urls),
    ).resolves.toMatchObject({ clientName: "Codex" });
  });

  it("accepts a missing scope and the generic refresh request", async () => {
    const without = params();
    without.delete("scope");
    for (const request of [
      without,
      params({ scope: "panelavo:access offline_access" }),
    ])
      await expect(
        validateMcpAuthorizationRequest(request, urls),
      ).resolves.toMatchObject({ scope: "panelavo:access" });
  });
});
