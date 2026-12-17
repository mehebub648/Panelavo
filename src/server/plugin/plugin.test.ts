import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  McpServer,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { z } from "zod4";
import { createLegacyMcpHandler } from "@/server/mcp/legacy-handler";
import { operationCommands, operationFixCommands } from "@/schemas/operations";
import { siteSectionToolSchema } from "@/server/mcp/site-section-tool-schema";

const network = vi.hoisted(() => ({ json: vi.fn(), fetch: vi.fn() }));
vi.mock("./network", () => ({
  panelJson: network.json,
  panelFetch: network.fetch,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    getCurrentUser: async () => ({
      id: "42",
      username: "alice",
      status: true,
      panelRole: "user",
      canCreateSites: false,
    }),
  }),
}));

import {
  browserGroup,
  createGroup,
  digest,
  groupSubject,
  pluginTransaction,
  requireGroup,
  type PluginServer,
} from "./store";
import { beginServerLogin, finishServerLogin } from "./login";
import {
  cachedPanelTools,
  disconnectServer,
  dropPanelSessions,
  serverCredentials,
} from "./remote";
import { createPluginMcpServer, createPublicPluginMcpServer } from "./server";
import { publicOperationCatalog } from "./public-operation-catalog";
import { createPanelavoMcpServer } from "@/server/mcp/server";
import { pluginHttp } from "./http";
import { pluginUrls, PLUGIN_COOKIE } from "./config";
import {
  clearMcpOAuthStoreForTests,
  completeMcpAuthorization,
  createMcpConsent,
  createMcpPersonalToken,
  createMcpTokenVerifier,
  exchangeMcpOAuthToken,
  mcpTokenVerifier,
  registerMcpOAuthClient,
  validateMcpAuthorizationRequest,
  type ValidatedMcpAuthorizationRequest,
} from "@/server/mcp/oauth";
import { getMcpPublicUrls } from "@/server/mcp/public-url";

const origin = "https://gateway.example.com";
const authorization = {
  clientId: "test-client",
} as ValidatedMcpAuthorizationRequest;
const remote = (): PluginServer => ({
  id: randomUUID(),
  origin: "https://source.example.com",
  label: "Production",
  clientId: "upstream-client",
  accessToken: "upstream-access-secret",
  refreshToken: "upstream-refresh-secret",
  expiresAt: Date.now() + 3600_000,
});
const tokenReply = () => ({
  access_token: "new-access-secret",
  refresh_token: "new-refresh-secret",
  token_type: "Bearer",
  scope: "panelavo:access",
  expires_in: 3600,
});
const data = (response: { structuredContent?: unknown }) =>
  response.structuredContent as Record<string, unknown>;
function req(
  path: string,
  body?: URLSearchParams,
  cookie?: string,
  from = origin,
) {
  return new NextRequest(`${origin}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      host: "gateway.example.com",
      "x-forwarded-proto": "https",
      ...(body
        ? { origin: from, "content-type": "application/x-www-form-urlencoded" }
        : {}),
      ...(cookie ? { cookie: `${PLUGIN_COOKIE}=${cookie}` } : {}),
    },
    body,
  });
}
describe("Panelavo plugin isolation and browser OAuth", () => {
  let dir: string;
  const connections: Array<() => Promise<void>> = [];
  const groups: string[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "panelavo-plugin-"));
    vi.stubEnv("PANEL_DATA_DIR", dir);
    vi.stubEnv("SESSION_SECRET", "test-session-secret-longer-than-thirty-two");
    vi.stubEnv("PANELAVO_PLUGIN_ENABLED", "1");
    await clearMcpOAuthStoreForTests();
    network.json.mockReset();
    network.fetch.mockReset();
  });
  afterEach(async () => {
    for (const close of connections.splice(0)) await close();
    for (const id of groups.splice(0)) dropPanelSessions(id);
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  const identity = () => ({
    id: "42",
    username: "alice",
    displayName: "Alice",
    role: "user",
    serverIp: "203.0.113.10",
    capabilities: {
      readWebsites: true,
      manageWebsites: false,
      createWebsites: false,
      hostWebsiteRepairs: false,
    },
  });
  async function upstream(
    account: Record<string, unknown> = identity(),
    access = { deleteSite: true, recovery: true },
  ) {
    const writes = vi.fn();
    const handler = createLegacyMcpHandler(() => {
      const server = new McpServer({ name: "sample-panel", version: "1" });
      server.registerTool(
        "panelavo_whoami",
        {
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        async () => ({
          content: [{ type: "text", text: JSON.stringify(account) }],
          structuredContent: account,
        }),
      );
      server.registerTool(
        "panelavo_write",
        {
          inputSchema: z.object({ filename: z.string() }),
          annotations: { readOnlyHint: false },
        },
        async ({ filename }, context) => {
          const answer = await context.mcpReq.elicitInput({
            message: "Change this sample file?",
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean" } },
              required: ["confirm"],
            },
          });
          if (answer.action !== "accept" || answer.content?.confirm !== true)
            return { content: [{ type: "text", text: "Cancelled" }] };
          writes(filename);
          return { content: [{ type: "text", text: "Changed" }] };
        },
      );
      server.registerTool(
        "panelavo_list_sites",
        {
          title: "List my websites",
          description:
            "List every website this Panelavo user can currently access, including labels, categories, aliases, and uptime state.",
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        async () => ({
          content: [{ type: "text", text: "site.example.test" }],
          structuredContent: { sites: [{ domain: "site.example.test" }] },
        }),
      );
      server.registerTool(
        "panelavo_manage_site_section",
        {
          title: "Manage a website area",
          inputSchema: siteSectionToolSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        async ({ domain, section, operation }, context) => {
          if (section === "backups" && operation.action === "recover") {
            const answer = await context.mcpReq.elicitInput({
              message: `Recover the retained pre-restore state for ${domain}?`,
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean" } },
                required: ["confirm"],
              },
            });
            if (answer.action !== "accept" || answer.content?.confirm !== true)
              return {
                content: [{ type: "text", text: "Cancelled" }],
                isError: true,
              };
          }
          writes(
            `${section}:${operation.action}:${domain}:${"id" in operation ? operation.id : ""}`,
          );
          return { content: [{ type: "text", text: "Changed" }] };
        },
      );
      if (access.deleteSite)
        server.registerTool(
          "panelavo_delete_site",
          {
            title: "Delete a website",
            description:
              "Permanently delete a website after checking project endpoints. Panelavo asks the signed-in user for a separate, exact-domain confirmation before deletion.",
            inputSchema: z.object({
              domain: z
                .string()
                .min(1)
                .max(253)
                .describe(
                  "The website's Panelavo system domain or visible domain.",
                ),
            }),
            annotations: {
              readOnlyHint: false,
              destructiveHint: true,
              idempotentHint: false,
              openWorldHint: true,
            },
          },
          async ({ domain }, context) => {
            const answer = await context.mcpReq.elicitInput({
              message: `Delete ${domain}?`,
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean" } },
                required: ["confirm"],
              },
            });
            if (answer.action !== "accept" || answer.content?.confirm !== true)
              return { content: [{ type: "text", text: "Cancelled" }] };
            writes(`delete:${domain}`);
            return { content: [{ type: "text", text: "Deleted" }] };
          },
        );
      if (access.recovery)
        server.registerTool(
          "panelavo_run_site_recovery",
          {
            title: "Run a controlled website recovery",
            description:
              "Run one strict allow-listed recovery: reapply the site-user ACL invariant, restart only this site's private rootless Docker runtime, or recover a journaled rootful-to-rootless migration. Migration recovery remains live Super Admin-only in the broker.",
            inputSchema: z.object({
              domain: z
                .string()
                .min(1)
                .max(253)
                .describe(
                  "The website's Panelavo system domain or visible domain.",
                ),
              action: z.enum([
                "repair-site-acl",
                "restart-rootless-runtime",
                "recover-rootless-migration",
              ]),
              timeoutSeconds: z
                .number()
                .int()
                .min(30)
                .max(1_800)
                .default(1_800),
            }),
            annotations: {
              readOnlyHint: false,
              destructiveHint: true,
              idempotentHint: true,
              openWorldHint: true,
            },
          },
          async ({ domain, action, timeoutSeconds }) => {
            writes(`${action}:${domain}:${timeoutSeconds}`);
            return { content: [{ type: "text", text: "Recovered" }] };
          },
        );
      server.registerTool(
        "panelavo_run_site_operation",
        {
          title: "Run a safe website operation",
          description:
            "Run an allow-listed Panelavo operation or repair. Inspect operations first and use only a command or fix currently marked ready. Host repairs remain Super Admin-only.",
          inputSchema: z.object({
            domain: z
              .string()
              .min(1)
              .max(253)
              .describe(
                "The website's Panelavo system domain or visible domain.",
              ),
            command: z.enum(operationCommands).optional(),
            fix: z.enum(operationFixCommands).optional(),
            script: z.string().max(64).optional(),
            name: z.string().max(100).optional(),
          }),
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        async (argumentsValue) => {
          writes(JSON.stringify(argumentsValue));
          return { content: [{ type: "text", text: "Operated" }] };
        },
      );
      return server;
    });
    network.fetch.mockImplementation(
      (input: string | URL | Request, init?: RequestInit) =>
        handler(new Request(input, init), {
          token: "upstream-access-secret",
          clientId: "upstream-client",
          scopes: [],
        }),
    );
    return writes;
  }
  async function gateway(groupId: string, accept = false) {
    const auth: AuthInfo = {
      token: `token-${groupId}`,
      clientId: "test-client",
      scopes: [],
      resource: new URL(`${origin}/connect/openai/mcp`),
      extra: { panelavoConnectionGroup: groupId },
    };
    const handler = createLegacyMcpHandler(createPluginMcpServer);
    const client = new Client(
      { name: "test", version: "1" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const prompt = vi.fn(async () => ({
      action: accept ? ("accept" as const) : ("decline" as const),
      ...(accept ? { content: { confirm: true } } : {}),
    }));
    client.setRequestHandler("elicitation/create", prompt);
    const transport = new StreamableHTTPClientTransport(
      new URL(`${origin}/connect/openai/mcp`),
      { fetch: (input, init) => handler(new Request(input, init), auth) },
    );
    await client.connect(transport);
    connections.push(async () => {
      await transport.terminateSession();
      await client.close();
    });
    return { client, prompt };
  }
  async function publicGateway(groupId: string, accept = false) {
    const auth: AuthInfo = {
      token: `public-token-${groupId}`,
      clientId: "public-test-client",
      scopes: [],
      resource: new URL(`${origin}/connect/openai/mcp`),
      extra: { panelavoConnectionGroup: groupId },
    };
    const handler = createLegacyMcpHandler(createPublicPluginMcpServer);
    const client = new Client(
      { name: "public-test", version: "1" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const prompt = vi.fn(async () => ({
      action: accept ? ("accept" as const) : ("decline" as const),
      ...(accept ? { content: { confirm: true } } : {}),
    }));
    client.setRequestHandler("elicitation/create", prompt);
    const transport = new StreamableHTTPClientTransport(
      new URL(`${origin}/connect/openai/mcp`),
      { fetch: (input, init) => handler(new Request(input, init), auth) },
    );
    await client.connect(transport);
    connections.push(async () => {
      await transport.terminateSession();
      await client.close();
    });
    return { client, prompt };
  }
  it("keeps public nested and background dispatch fixed before input filtering", async () => {
    const canonical = createPanelavoMcpServer({
      user: {
        id: "catalog-test",
        username: "catalog-test",
        panelRole: "super-admin",
        role: "admin",
        canCreateSites: true,
        status: true,
      },
      cloudPanel: { cookies: {} },
      authentication: "mcp",
      credentialId: "catalog-test",
    });
    const client = new Client({ name: "catalog-test", version: "1" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await canonical.connect(serverTransport);
      await client.connect(clientTransport);
      const catalog = publicOperationCatalog((await client.listTools()).tools);
      const dispatch = (name: string, input: Record<string, unknown>) =>
        catalog.find((operation) => operation.name === name)!.dispatch(input);
      expect(
        dispatch("panelavo_domains_add_alias", {
          domain: "site.example.test",
          operation: { action: "remove-alias", domain: "alias.example.test" },
        }),
      ).toEqual({
        name: "panelavo_manage_site_domains",
        arguments: {
          domain: "site.example.test",
          operation: { action: "add-alias", domain: "alias.example.test" },
        },
      });
      expect(
        dispatch("panelavo_file_manager_new_folder", {
          domain: "site.example.test",
          section: "backups",
          operation: { action: "delete", path: "public", name: "folder" },
        }),
      ).toEqual({
        name: "panelavo_manage_site_section",
        arguments: {
          domain: "site.example.test",
          section: "file-manager",
          operation: { action: "new-folder", path: "public", name: "folder" },
        },
      });
      expect(
        dispatch("panelavo_run_npm_ci", {
          domain: "site.example.test",
          background: true,
          timeoutSeconds: 60,
          kind: "backup",
          command: "compose-down",
        }),
      ).toEqual({
        name: "panelavo_start_site_job",
        arguments: {
          domain: "site.example.test",
          timeoutSeconds: 60,
          job: { kind: "operation", command: "npm-ci" },
        },
      });
      expect(
        dispatch("panelavo_backups_recover", {
          domain: "site.example.test",
          operation: { action: "restore", id: "recovery-123" },
        }),
      ).toEqual({
        name: "panelavo_manage_site_section",
        arguments: {
          domain: "site.example.test",
          section: "backups",
          operation: { action: "recover", id: "recovery-123" },
        },
      });
    } finally {
      await client.close();
      await canonical.close();
    }
  });
  it("keeps browser cookies hashed and upstream credentials encrypted", async () => {
    const first = await createGroup(authorization);
    const second = await createGroup(authorization);
    const source = remote();
    await pluginTransaction((s) => {
      requireGroup(s, first.group.id).servers.push(source);
    });
    expect((await browserGroup(first.cookie))?.id).toBe(first.group.id);
    expect((await browserGroup(second.cookie))?.servers).toHaveLength(0);
    expect(await browserGroup("x".repeat(43))).toBeUndefined();
    const stored = await readFile(
      join(dir, "plugin-connections.enc.json"),
      "utf8",
    );
    for (const secret of [
      first.cookie,
      first.group.csrf,
      source.accessToken,
      source.refreshToken,
    ])
      expect(stored).not.toContain(secret);
    await expect(serverCredentials(second.group.id, source.id)).rejects.toThrow(
      "not connected",
    );
  });
  it("uses PKCE, rejects cross-browser and wrong-issuer callbacks, and consumes each state once", async () => {
    await upstream();
    const { group } = await createGroup(authorization);
    network.json.mockImplementation(async (_o, path) =>
      path === "/oauth/register"
        ? { client_id: "upstream-client" }
        : tokenReply(),
    );
    const login = new URL(
      await beginServerLogin(
        group.id,
        group.browserHash,
        { origin: "https://source.example.com", label: "Production" },
        origin,
      ),
    );
    expect(login.searchParams.get("code_challenge_method")).toBe("S256");
    expect(login.searchParams.get("resource")).toBe(
      "https://source.example.com/mcp",
    );
    const state = login.searchParams.get("state")!;
    await expect(
      finishServerLogin("another-browser", state, "code"),
    ).rejects.toThrow("different browser");
    await expect(
      finishServerLogin(
        group.browserHash,
        state,
        "code",
        "https://wrong.example.com",
      ),
    ).rejects.toThrow("origin");
    await finishServerLogin(
      group.browserHash,
      state,
      "code",
      "https://source.example.com",
    );
    const tokenCall = network.json.mock.calls.find(
      (c) => c[1] === "/oauth/token",
    )!;
    expect(digest(tokenCall[2].get("code_verifier"))).toBe(
      login.searchParams.get("code_challenge"),
    );
    expect(
      await pluginTransaction((s) => requireGroup(s, group.id).servers.length),
    ).toBe(1);
    await expect(
      finishServerLogin(group.browserHash, state, "code"),
    ).rejects.toThrow("expired");
  });
  it("connects two servers and routes each using its own credentials", async () => {
    await upstream();
    const { group } = await createGroup(authorization);
    const a = remote();
    const b = {
      ...remote(),
      origin: "https://second.example.com",
      accessToken: "second-access",
      label: "Staging",
    };
    await pluginTransaction((s) => {
      requireGroup(s, group.id).servers.push(a, b);
    });
    const { client } = await gateway(group.id);
    const list = await client.callTool({
      name: "panelavo_connected_servers",
      arguments: {},
    });
    expect(list.structuredContent).toMatchObject({
      servers: expect.any(Array),
    });
    expect(
      (list.structuredContent as { servers: unknown[] }).servers,
    ).toHaveLength(2);
    const calls = network.fetch.mock.calls.map(
      ([input, init]) => new Request(input, init),
    );
    expect(
      calls.some(
        (r) =>
          r.url.startsWith(b.origin) &&
          r.headers.get("authorization") === "Bearer second-access",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (r) =>
          r.url.startsWith(a.origin) &&
          r.headers.get("authorization") === `Bearer ${a.accessToken}`,
      ),
    ).toBe(true);
  });
  describe("reused read-only sessions", () => {
    const methods = () =>
      network.fetch.mock.calls.map(([input, init]) => {
        const request = new Request(input, init);
        let method = "";
        try {
          method = JSON.parse(String(init?.body ?? "{}")).method ?? "";
        } catch {
          method = "";
        }
        return {
          http: request.method,
          method,
          token: request.headers.get("authorization"),
        };
      });
    async function connectedSource() {
      const writes = await upstream();
      const { group } = await createGroup(authorization);
      groups.push(group.id);
      const source = remote();
      await pluginTransaction((s) => {
        requireGroup(s, group.id).servers.push(source);
      });
      const { client } = await gateway(group.id);
      const read = () =>
        client.callTool({
          name: "panelavo_read_server",
          arguments: { serverId: source.id, tool: "panelavo_whoami", arguments: {} },
        });
      return { client, group, read, source, writes };
    }

    it("costs a repeated read one request to the server", async () => {
      const { read } = await connectedSource();
      network.fetch.mockClear();
      expect((await read()).isError).not.toBe(true);
      expect(methods().map((entry) => entry.method)).toEqual(
        expect.arrayContaining(["initialize", "tools/list", "tools/call"]),
      );
      network.fetch.mockClear();
      expect((await read()).structuredContent).toMatchObject({ id: "42" });
      expect(methods()).toEqual([
        expect.objectContaining({ http: "POST", method: "tools/call" }),
      ]);
    });

    it("lets a change reuse the tool list but not the session", async () => {
      const { client, read, source } = await connectedSource();
      await read();
      network.fetch.mockClear();
      await client.callTool({
        name: "panelavo_change_server",
        arguments: {
          serverId: source.id,
          tool: "panelavo_write",
          arguments: { filename: "sample.txt" },
        },
      });
      const sent = methods().map((entry) => entry.method);
      expect(sent).toContain("initialize");
      expect(sent).toContain("tools/call");
      expect(sent).not.toContain("tools/list");
    });

    it("starts a new session when the access token changes", async () => {
      const { group, read, source } = await connectedSource();
      await read();
      await pluginTransaction((s) => {
        requireGroup(s, group.id).servers[0].accessToken = "rotated-access";
      });
      network.fetch.mockClear();
      expect((await read()).isError).not.toBe(true);
      const sent = methods();
      expect(sent.map((entry) => entry.method)).toContain("initialize");
      expect(
        sent.filter((entry) => entry.method).every(
          (entry) => entry.token === "Bearer rotated-access",
        ),
      ).toBe(true);
      expect(cachedPanelTools(group.id, { ...source, accessToken: "rotated-access" })).toBeDefined();
    });

    it("repeats a read once on a fresh session when the reused one fails", async () => {
      const { read } = await connectedSource();
      await read();
      const working = network.fetch.getMockImplementation()!;
      network.fetch.mockImplementationOnce(async () => {
        throw new TypeError("fetch failed");
      });
      network.fetch.mockClear();
      network.fetch.mockImplementation(working);
      const answer = await read();
      expect(answer.isError).not.toBe(true);
      expect(answer.structuredContent).toMatchObject({ id: "42" });
      expect(methods().map((entry) => entry.method)).toContain("initialize");
    });

    it("forgets the session and tool list when the server is disconnected", async () => {
      const { group, read, source } = await connectedSource();
      await read();
      expect(cachedPanelTools(group.id, source)).toBeDefined();
      network.json.mockResolvedValue({});
      await disconnectServer(group.id, source.id);
      expect(cachedPanelTools(group.id, source)).toBeUndefined();
    });
  });

  it("blocks writes through read-only routing and forwards confirmations without accepting them", async () => {
    const writes = await upstream();
    const { group } = await createGroup(authorization);
    const source = remote();
    await pluginTransaction((s) => {
      requireGroup(s, group.id).servers.push(source);
    });
    const args = {
      serverId: source.id,
      tool: "panelavo_write",
      arguments: { filename: "sample.txt" },
    };
    const declined = await gateway(group.id);
    expect(
      (
        await declined.client.callTool({
          name: "panelavo_read_server",
          arguments: args,
        })
      ).isError,
    ).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    await declined.client.callTool({
      name: "panelavo_change_server",
      arguments: args,
    });
    expect(declined.prompt).toHaveBeenCalledOnce();
    expect(writes).not.toHaveBeenCalled();
    const accepted = await gateway(group.id, true);
    expect(
      (
        await accepted.client.callTool({
          name: "panelavo_change_server",
          arguments: args,
        })
      ).isError,
    ).not.toBe(true);
    expect(writes).toHaveBeenCalledExactlyOnceWith("sample.txt");
  });
  it("publishes concrete public tools and dispatches only their fixed upstream action", async () => {
    const writes = await upstream();
    const { group } = await createGroup(authorization);
    const source = remote();
    await pluginTransaction((s) => {
      requireGroup(s, group.id).servers.push(source);
    });
    const declined = await publicGateway(group.id, false);
    const declinedRecovery = await declined.client.callTool({
      name: "panelavo_backups_recover",
      arguments: {
        serverId: source.id,
        domain: "site.example.test",
        operation: { id: "recovery-123" },
      },
    });
    expect(declinedRecovery.isError).toBe(true);
    expect(declined.prompt).toHaveBeenCalledOnce();
    expect(writes).not.toHaveBeenCalledWith(
      "backups:recover:site.example.test:recovery-123",
    );
    const { client, prompt } = await publicGateway(group.id, true);
    const tools = (await client.listTools()).tools;
    const names = tools.map((tool) => tool.name);
    expect(tools).toHaveLength(180);
    expect(
      tools.filter((tool) => tool.name === "panelavo_get_guide"),
    ).toHaveLength(1);
    expect(
      Object.keys(
        tools.find((tool) => tool.name === "panelavo_get_guide")!.inputSchema
          .properties ?? {},
      ),
    ).toEqual(["topic"]);
    expect(names).toContain("panelavo_report_issue");
    expect(
      tools
        .filter(
          (tool) =>
            !["panelavo_get_profile", "panelavo_connected_servers"].includes(
              tool.name,
            ),
        )
        .every(
          (tool) =>
            typeof tool.annotations?.readOnlyHint === "boolean" &&
            typeof tool.annotations.destructiveHint === "boolean" &&
            typeof tool.annotations.idempotentHint === "boolean" &&
            typeof tool.annotations.openWorldHint === "boolean",
        ),
    ).toBe(true);
    expect(names).toContain("panelavo_list_sites");
    expect(names).toContain("panelavo_delete_site");
    expect(names).toContain("panelavo_recover_repair_site_acl");
    expect(names).toContain("panelavo_git_resolve_conflict");
    expect(names).toContain("panelavo_save_deploy_hook_plan");
    expect(names).toContain("panelavo_backups_recover");
    expect(
      tools.find((tool) => tool.name === "panelavo_cron_jobs_history")
        ?.annotations,
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(
      tools.find((tool) => tool.name === "panelavo_cron_jobs_run")?.annotations
        ?.readOnlyHint,
    ).toBe(false);
    expect(
      tools.find((tool) => tool.name === "panelavo_update_project_endpoint")
        ?.annotations?.openWorldHint,
    ).toBe(true);
    expect(names).not.toContain("panelavo_available_actions");
    expect(names).not.toContain("panelavo_read_server");
    expect(names).not.toContain("panelavo_change_server");
    for (const hidden of [
      "panelavo_start_site_job",
      "panelavo_run_site_recovery",
      "panelavo_configure_deploy_hooks",
      "panelavo_configure_offsite_backup",
      "panelavo_manage_offsite_backup",
      "panelavo_manage_site_domains",
      "panelavo_manage_site_section",
      "panelavo_run_site_operation",
    ])
      expect(names).not.toContain(hidden);
    const deletion = tools.find(
      (tool) => tool.name === "panelavo_delete_site",
    )!;
    expect(deletion.inputSchema).toMatchObject({
      properties: {
        serverId: { type: "string", format: "uuid" },
        domain: { type: "string" },
      },
      required: expect.arrayContaining(["serverId", "domain"]),
    });
    expect(deletion.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    const listed = await client.callTool({
      name: "panelavo_list_sites",
      arguments: { serverId: source.id },
    });
    expect(listed.structuredContent).toEqual({
      sites: [{ domain: "site.example.test" }],
    });
    const recovered = await client.callTool({
      name: "panelavo_recover_repair_site_acl",
      arguments: {
        serverId: source.id,
        domain: "site.example.test",
        timeoutSeconds: 60,
      },
    });
    expect(recovered.isError).not.toBe(true);
    expect(writes).toHaveBeenCalledWith("repair-site-acl:site.example.test:60");
    const override = await client.callTool({
      name: "panelavo_recover_repair_site_acl",
      arguments: {
        serverId: source.id,
        domain: "site.example.test",
        timeoutSeconds: 60,
        action: "recover-rootless-migration",
      },
    });
    expect(override.isError).not.toBe(true);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes).not.toHaveBeenCalledWith(
      "recover-rootless-migration:site.example.test:60",
    );
    const operation = await client.callTool({
      name: "panelavo_run_npm_ci",
      arguments: {
        serverId: source.id,
        domain: "site.example.test",
        command: "compose-down",
      },
    });
    expect(operation.isError).not.toBe(true);
    expect(writes).toHaveBeenCalledWith(
      JSON.stringify({ domain: "site.example.test", command: "npm-ci" }),
    );
    expect(writes).not.toHaveBeenCalledWith(
      JSON.stringify({
        domain: "site.example.test",
        command: "compose-down",
      }),
    );
    const backupRecovery = await client.callTool({
      name: "panelavo_backups_recover",
      arguments: {
        serverId: source.id,
        domain: "site.example.test",
        operation: { id: "recovery-123" },
      },
    });
    expect(backupRecovery.isError).not.toBe(true);
    expect(writes).toHaveBeenCalledWith(
      "backups:recover:site.example.test:recovery-123",
    );
    const changed = await client.callTool({
      name: "panelavo_delete_site",
      arguments: { serverId: source.id, domain: "site.example.test" },
    });
    expect(changed.isError).not.toBe(true);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(writes).toHaveBeenCalledWith("delete:site.example.test");
  });
  it("keeps the full public catalog but refuses actions missing from live permissions", async () => {
    await upstream(identity(), { deleteSite: false, recovery: false });
    const { group } = await createGroup(authorization);
    const source = remote();
    await pluginTransaction((s) => {
      requireGroup(s, group.id).servers.push(source);
    });
    const { client, prompt } = await publicGateway(group.id, true);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
      "panelavo_delete_site",
    );
    const denied = await client.callTool({
      name: "panelavo_delete_site",
      arguments: { serverId: source.id, domain: "site.example.test" },
    });
    expect(denied.isError).toBe(true);
    expect(prompt).not.toHaveBeenCalled();
  });
  it("labels accounts with server IPs and preserves opaque profile IDs across reconnect, rename, token and role changes", async () => {
    const account = identity();
    await upstream(account);
    const { group, cookie } = await createGroup(authorization);
    await pluginTransaction((s) =>
      requireGroup(s, group.id).servers.push(remote()),
    );
    const { client } = await gateway(group.id);
    const declaration = (await client.listTools()).tools.find(
      (t) => t.name === "panelavo_get_profile",
    );
    expect(declaration?._meta?.["openai/profile"]).toBe(true);
    expect(declaration?.annotations?.readOnlyHint).toBe(true);
    expect(declaration?.outputSchema?.required).toContain("id");
    const first = await client.callTool({
      name: "panelavo_get_profile",
      arguments: {},
    });
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({
      id: expect.stringMatching(/^prf_/),
      nickname: "203.0.113.10 · Alice",
    });
    await pluginTransaction((s) => {
      delete requireGroup(s, group.id).authorization;
    });
    const html = await (
      await pluginHttp(req("/connect", undefined, cookie))
    ).text();
    expect(html).toContain("Production · 203.0.113.10");
    expect(html).toContain("Read-only");
    account.displayName = "Renamed";
    account.username = "renamed";
    account.role = "admin";
    account.capabilities.manageWebsites = true;
    account.capabilities.createWebsites = true;
    const reconnect = await createGroup(authorization);
    await pluginTransaction((s) => {
      s.groups = s.groups.filter((g) => g.id !== group.id);
      requireGroup(s, reconnect.group.id).servers.push({
        ...remote(),
        label: "Renamed server",
        accessToken: "different-token",
      });
    });
    const next = await gateway(reconnect.group.id);
    const second = await next.client.callTool({
      name: "panelavo_get_profile",
      arguments: {},
    });
    expect(data(second).id).toBe(data(first).id);
    expect(data(second).nickname).toBe("203.0.113.10 · Renamed");
    const list = await next.client.callTool({
      name: "panelavo_connected_servers",
      arguments: {},
    });
    expect(data(list).servers).toMatchObject([
      {
        serverIp: "203.0.113.10",
        identity: {
          capabilities: { manageWebsites: true, createWebsites: true },
        },
      },
    ]);
    account.id = "43";
    const different = await next.client.callTool({
      name: "panelavo_get_profile",
      arguments: {},
    });
    expect(data(different).id).not.toBe(data(first).id);
  });
  it("identifies the full server-account set independent of connection order", async () => {
    await upstream();
    const one = await createGroup(authorization);
    const two = await createGroup(authorization);
    const firstServer = remote();
    const secondServer = { ...remote(), origin: "https://second.example.com" };
    await pluginTransaction((s) => {
      requireGroup(s, one.group.id).servers.push(firstServer, secondServer);
      requireGroup(s, two.group.id).servers.push(
        { ...secondServer, id: randomUUID() },
        { ...firstServer, id: randomUUID() },
      );
    });
    const a = await gateway(one.group.id);
    const b = await gateway(two.group.id);
    const first = await a.client.callTool({
      name: "panelavo_get_profile",
      arguments: {},
    });
    const second = await b.client.callTool({
      name: "panelavo_get_profile",
      arguments: {},
    });
    expect(first.isError).not.toBe(true);
    expect(data(first).id).toBe(data(second).id);
    network.json.mockResolvedValue({});
    await disconnectServer(
      two.group.id,
      await pluginTransaction(
        (s) => requireGroup(s, two.group.id).servers[0].id,
      ),
    );
    const subset = await b.client.callTool({
      name: "panelavo_get_profile",
      arguments: {},
    });
    expect(data(subset).id).not.toBe(data(first).id);
  });
  it("does not invent profiles for unauthenticated, empty or outdated connections, or treat a hostname as an IP", async () => {
    const account: Record<string, unknown> = identity();
    await upstream(account);
    const { group } = await createGroup(authorization);
    const { client } = await gateway(group.id);
    const call = () =>
      client.callTool({ name: "panelavo_get_profile", arguments: {} });
    expect((await call()).isError).toBe(true);
    await pluginTransaction((s) =>
      requireGroup(s, group.id).servers.push(remote()),
    );
    account.serverIp = "server.example.com";
    expect(data(await call()).nickname).toBe("source.example.com · Alice");
    const list = await client.callTool({
      name: "panelavo_connected_servers",
      arguments: {},
    });
    expect(data(list).servers).toMatchObject([{ serverIp: null }]);
    delete account.id;
    expect((await call()).isError).toBe(true);
    account.id = "42";
    network.fetch.mockRejectedValue(new Error("Expired authentication"));
    expect((await call()).isError).toBe(true);
  });
  it("coalesces concurrent refreshes and erases credentials even when revocation is offline", async () => {
    const { group } = await createGroup(authorization);
    const source = { ...remote(), expiresAt: Date.now() - 1 };
    await pluginTransaction((s) => {
      requireGroup(s, group.id).servers.push(source);
    });
    network.json.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return tokenReply();
    });
    const results = await Promise.all([
      serverCredentials(group.id, source.id),
      serverCredentials(group.id, source.id),
    ]);
    expect(network.json).toHaveBeenCalledOnce();
    expect(results.every((r) => r.refreshToken === "new-refresh-secret")).toBe(
      true,
    );
    network.json.mockRejectedValue(new Error("Offline"));
    await disconnectServer(group.id, source.id);
    await expect(serverCredentials(group.id, source.id)).rejects.toThrow(
      "not connected",
    );
  });
  it("rejects CSRF and disables the connection service unless explicitly enabled", async () => {
    const { group, cookie } = await createGroup(authorization);
    const body = new URLSearchParams({ csrf: group.csrf });
    expect(
      (
        await pluginHttp(
          req("/connect/disconnect", body, cookie, "https://evil.example.com"),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await pluginHttp(
          req(
            "/connect/disconnect",
            new URLSearchParams({ csrf: "wrong" }),
            cookie,
          ),
        )
      ).status,
    ).toBe(403);
    expect((await browserGroup(cookie))?.id).toBe(group.id);
    vi.stubEnv("PANELAVO_PLUGIN_ENABLED", "0");
    expect((await pluginHttp(req("/connect"))).status).toBe(404);
  });
  it("keeps gateway tokens separate from local users and rejects deleted connection groups", async () => {
    const urls = pluginUrls(req("/connect"));
    const client = await registerMcpOAuthClient({
      client_name: "Test",
      redirect_uris: ["http://127.0.0.1:3210/callback"],
    });
    const verifier = "v".repeat(64);
    const authorization = await validateMcpAuthorizationRequest(
      new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: client.redirect_uris[0],
        response_type: "code",
        scope: "panelavo:access",
        resource: urls.resource,
        code_challenge: digest(verifier),
        code_challenge_method: "S256",
      }),
      urls,
    );
    const { group } = await createGroup(authorization);
    const subject = groupSubject(group);
    const consent = await createMcpConsent(authorization, subject);
    const redirect = new URL(
      await completeMcpAuthorization(consent.token, "approve", subject),
    );
    const tokens = await exchangeMcpOAuthToken(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: client.redirect_uris[0],
        code: redirect.searchParams.get("code")!,
        code_verifier: verifier,
        resource: urls.resource,
      }),
      urls,
    );
    await expect(
      mcpTokenVerifier.verifyAccessToken(tokens.access_token),
    ).rejects.toMatchObject({ code: "invalid_token" });
    const pluginVerifier = createMcpTokenVerifier({
      resource: urls.resource,
      resolve: async (id) => {
        await pluginTransaction((s) => requireGroup(s, id));
      },
    });
    expect(
      (await pluginVerifier.verifyAccessToken(tokens.access_token)).extra
        ?.panelavoConnectionGroup,
    ).toBe(group.id);
    const personal = await createMcpPersonalToken(
      "42",
      "alice",
      { name: "Personal", expiresInDays: 30 },
      getMcpPublicUrls(req("/mcp")),
    );
    await expect(
      pluginVerifier.verifyAccessToken(personal.token),
    ).rejects.toMatchObject({ code: "invalid_token" });
    await pluginTransaction((s) => {
      s.groups = [];
    });
    await expect(
      pluginVerifier.verifyAccessToken(tokens.access_token),
    ).rejects.toThrow("expired");
  });
});
