import {
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
  type CallToolResult,
  type ListToolsResult,
  type McpServer,
} from "@modelcontextprotocol/server";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import type { PanelRole } from "@/types/cloudpanel";

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  listSites: vi.fn(),
  manageSiteSectionForActor: vi.fn(),
  getSiteSectionForActor: vi.fn(),
  getServerPublicIp: vi.fn(),
  getSiteDomainsForActor: vi.fn(),
  getSiteDnsForActor: vi.fn(),
  listLinkedServicesForActor: vi.fn(),
  getSiteUptimeForActor: vi.fn(),
  getSiteDeployHooksForActor: vi.fn(),
  getSiteBackupAutomationForActor: vi.fn(),
  getCloudPanelClient: vi.fn(),
  getInstallationIdentity: vi.fn(),
  confirmationRequire: vi.fn(),
  reportPanelavoIssue: vi.fn(),
}));

vi.mock("@/server/security/log", () => ({
  audit: mocks.audit,
  auditContext: (value: unknown) => value,
}));
vi.mock("@/server/network/server-ip", () => ({
  getServerPublicIp: mocks.getServerPublicIp,
}));
vi.mock("@/server/sites/site-domain-service", () => ({
  getSiteDomainsForActor: mocks.getSiteDomainsForActor,
  getSiteDnsForActor: mocks.getSiteDnsForActor,
  manageSiteDomainsForActor: vi.fn(),
  pointSiteDnsForActor: vi.fn(),
}));
vi.mock("@/server/sites/linked-service-service", () => ({
  createLinkedServiceForActor: vi.fn(),
  deleteProjectEndpointForActor: vi.fn(),
  listLinkedServicesForActor: mocks.listLinkedServicesForActor,
  listProjectPortsForActor: vi.fn(),
  updateProjectEndpointForActor: vi.fn(),
  verifyProjectEndpointForActor: vi.fn(),
}));
vi.mock("@/server/sites/site-automation-service", () => ({
  getSiteBackupAutomationForActor: mocks.getSiteBackupAutomationForActor,
  getSiteDeployHooksForActor: mocks.getSiteDeployHooksForActor,
  getSiteUptimeForActor: mocks.getSiteUptimeForActor,
  manageSiteOffsiteBackupForActor: vi.fn(),
  removeSiteOffsiteDestinationForActor: vi.fn(),
  saveSiteBackupScheduleForActor: vi.fn(),
  saveSiteDeployHooksForActor: vi.fn(),
  saveSiteOffsiteDestinationForActor: vi.fn(),
  saveSiteUptimeForActor: vi.fn(),
}));
vi.mock("@/server/sites/site-section-service", () => ({
  manageSiteSectionForActor: mocks.manageSiteSectionForActor,
  getSiteSectionForActor: mocks.getSiteSectionForActor,
}));

vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: mocks.getCloudPanelClient,
}));
vi.mock("@/server/registration/identity", () => ({
  getInstallationIdentity: mocks.getInstallationIdentity,
}));
vi.mock("@/server/settings/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/settings/store")>(),
  getServerProfile: async () => ({ nickname: "Primary", expiresOn: "", location: "", cloudLabel: "", cloudLocation: "" }),
}));
vi.mock("@/server/monitoring/panel-uptime", () => ({
  getPanelUptime: async () => ({ upSince: 1, recordedSince: 1, percent: { day: 100, week: 100, month: 100 }, outages: [] }),
}));
vi.mock("@/server/feedback/report", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/feedback/report")>(),
  reportPanelavoIssue: mocks.reportPanelavoIssue,
}));
vi.mock("@/server/mcp/confirmation", () => ({
  createMcpConfirmationManager: vi.fn(() => ({
    require: mocks.confirmationRequire,
    verifyRequestState: vi.fn(),
  })),
}));

import { AppError } from "@/server/cloudpanel/errors";
import { PANELAVO_INSTRUCTIONS } from "./instructions";
import { createPanelavoMcpServer } from "./server";

const BASE_TOOLS = [
  "panelavo_report_issue",
  "panelavo_get_guide",
  "panelavo_get_installation_identity",
  "panelavo_get_site",
  "panelavo_get_site_dns",
  "panelavo_get_site_domains",
  "panelavo_get_site_section",
  "panelavo_get_site_uptime",
  "panelavo_list_activity",
  "panelavo_list_linked_services",
  "panelavo_list_sites",
  "panelavo_whoami",
];

const CREATE_TOOLS = [
  "panelavo_create_site",
  "panelavo_get_site_creation_options",
];

const WRITE_TOOLS = [
  "panelavo_list_files",
  "panelavo_read_file",
  "panelavo_write_file",
  "panelavo_upload_file",
  "panelavo_read_site_log",
  "panelavo_restart_site",
  "panelavo_begin_artifact_upload",
  "panelavo_upload_artifact_chunk",
  "panelavo_cancel_site_job",
  "panelavo_configure_backup_schedule",
  "panelavo_configure_deploy_hooks",
  "panelavo_configure_offsite_backup",
  "panelavo_configure_site_uptime",
  "panelavo_create_backup",
  "panelavo_create_linked_service",
  "panelavo_create_project_endpoint",
  "panelavo_delete_project_endpoint",
  "panelavo_delete_artifact_upload",
  "panelavo_deploy_artifact_release",
  "panelavo_delete_site",
  "panelavo_diagnose_site_proxy",
  "panelavo_deploy_site",
  "panelavo_execute_terminal_command",
  "panelavo_get_artifact_upload",
  "panelavo_get_site_job",
  "panelavo_get_site_automation",
  "panelavo_inspect_lancedb",
  "panelavo_manage_offsite_backup",
  "panelavo_manage_site_domains",
  "panelavo_manage_site_section",
  "panelavo_create_lancedb_snapshot",
  "panelavo_list_site_jobs",
  "panelavo_list_project_ports",
  "panelavo_list_site_releases",
  "panelavo_point_site_dns",
  "panelavo_run_site_operation",
  "panelavo_run_site_recovery",
  "panelavo_restore_lancedb_snapshot",
  "panelavo_rollback_site_release",
  "panelavo_start_site_job",
  "panelavo_update_site",
  "panelavo_update_project_endpoint",
  "panelavo_verify_project_endpoint",
];

const SERVER_TOOLS = [
  "panelavo_get_server_information",
  "panelavo_get_server_resources",
];

const ADMIN_TOOLS = [
  "panelavo_get_panel_settings",
  "panelavo_get_update_status",
  "panelavo_get_vpn",
  "panelavo_install_update",
  "panelavo_list_site_moves",
  "panelavo_list_users",
  "panelavo_manage_site_move",
  "panelavo_manage_user",
  "panelavo_manage_vpn",
  "panelavo_read_audit_log",
  "panelavo_test_notifications",
  "panelavo_update_panel_settings",
];

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number; result: unknown }
  | { jsonrpc: "2.0"; id: string | number; error: unknown };

function actor(role: PanelRole): PanelActor {
  return {
    user: {
      id: `user-${role}`,
      username: role,
      panelRole: role,
      canCreateSites: role !== "user",
    },
    cloudPanel: { cookies: {}, usernameHint: role },
    authentication: "mcp",
    credentialId: `grant-${role}`,
  };
}

async function connect(server: McpServer) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  let requestId = 0;
  const pending = new Map<
    string | number,
    {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
    }
  >();

  clientTransport.onmessage = (message) => {
    if (!("id" in message) || message.id === null) return;
    if (!("result" in message) && !("error" in message)) return;
    const response = message as JsonRpcResponse;
    const waiter = pending.get(response.id);
    if (!waiter) return;
    pending.delete(response.id);
    if ("error" in response) waiter.reject(response.error);
    else waiter.resolve(response.result);
  };

  await clientTransport.start();
  await server.connect(serverTransport);

  async function request<T>(method: string, params?: Record<string, unknown>) {
    const id = ++requestId;
    const response = new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
    });
    await clientTransport.send({
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {}),
    });
    return response;
  }

  await request("initialize", {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "Panelavo surface test", version: "1.0.0" },
  });
  await clientTransport.send({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });

  return {
    listTools: () => request<ListToolsResult>("tools/list", {}),
    callTool: (name: string, argumentsValue: Record<string, unknown>) =>
      request<CallToolResult>("tools/call", {
        name,
        arguments: argumentsValue,
      }),
    close: () => server.close(),
  };
}

function toolNames(list: ListToolsResult) {
  return list.tools.map((tool) => tool.name).sort();
}

function tool(list: ListToolsResult, name: string) {
  const found = list.tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Expected MCP tool ${name}.`);
  return found;
}

describe("MCP role-aware tool surface", () => {
  const connected: Array<{ close: () => Promise<void> }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.audit.mockResolvedValue(undefined);
    mocks.listSites.mockResolvedValue([{ domain: "site.example.test" }]);
    mocks.manageSiteSectionForActor.mockResolvedValue({ success: true });
    mocks.getServerPublicIp.mockResolvedValue("203.0.113.10");
    mocks.getInstallationIdentity.mockResolvedValue({
      serverId: "0199c796-9c00-7000-8000-000000000001",
      publicIp: "203.0.113.10",
      version: "0.1.185",
      panelOrigin: "https://panel.example.test",
      accessPolicyProtocol: 1,
    });
    mocks.getCloudPanelClient.mockReturnValue({
      listSites: mocks.listSites,
      getServerInfo: vi.fn(),
      getServerResources: vi.fn(),
    });
    // Stands for the connection guard refusing a protected call, so tests
    // can see that it runs before any writer.
    mocks.confirmationRequire.mockImplementation(() => {
      throw new Error("Refused by the test connection guard.");
    });
  });

  afterEach(async () => {
    await Promise.all(connected.splice(0).map((client) => client.close()));
  });

  async function toolsFor(role: PanelRole) {
    const client = await connect(createPanelavoMcpServer(actor(role)));
    connected.push(client);
    return client.listTools();
  }

  it.each([
    ["user", BASE_TOOLS],
    ["admin", [...BASE_TOOLS, ...CREATE_TOOLS, ...WRITE_TOOLS]],
    [
      "manager",
      [...BASE_TOOLS, ...CREATE_TOOLS, ...WRITE_TOOLS, ...SERVER_TOOLS],
    ],
    [
      "super-admin",
      [...BASE_TOOLS, ...CREATE_TOOLS, ...WRITE_TOOLS, ...SERVER_TOOLS],
    ],
  ] satisfies Array<[PanelRole, string[]]>)(
    "lists only the live %s role's effective tools",
    async (role, expected) => {
      expect(toolNames(await toolsFor(role))).toEqual(expected.sort());
    },
  );

  it("lets a read-only role submit non-destructive feedback without recording report content in audit", async () => {
    const currentActor = actor("user");
    const client = await connect(createPanelavoMcpServer(currentActor));
    connected.push(client);
    const receipt = { reportId: "report-1", status: "received" };
    mocks.reportPanelavoIssue.mockResolvedValue(receipt);
    const input = { category: "limitation", title: "Missing tool", description: "The requested supported action is unavailable." };
    const advertised = tool(await client.listTools(), "panelavo_report_issue");
    expect(advertised.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    expect((await client.callTool("panelavo_report_issue", input)).structuredContent).toEqual(receipt);
    expect(mocks.reportPanelavoIssue).toHaveBeenCalledWith(currentActor, input);
    expect(mocks.confirmationRequire).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith("mcp.tool.called", "success", expect.objectContaining({
      target: { type: "feedback" },
      details: { tool: "panelavo_report_issue", credentialId: "grant-user", category: "limitation" },
    }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(input.description);
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(input.title);
  });

  it("asks the assistant to report an unexpected Panelavo failure, but not a refused request", async () => {
    const client = await connect(createPanelavoMcpServer(actor("user")));
    connected.push(client);
    const input = { category: "bug", title: "T", description: "D" };
    // Reporting itself never asks for another report.
    mocks.reportPanelavoIssue.mockRejectedValue(new TypeError("broken"));
    expect(JSON.stringify(await client.callTool("panelavo_report_issue", input))).not.toContain("Submit it now");

    mocks.getCloudPanelClient.mockImplementationOnce(() => {
      throw new TypeError("undefined is not a function");
    });
    expect(JSON.stringify(await client.callTool("panelavo_list_sites", {}))).toContain("Submit it now with panelavo_report_issue");
    mocks.getCloudPanelClient.mockImplementationOnce(() => {
      throw new AppError("FORBIDDEN", "You cannot open this website.", 403);
    });
    expect(JSON.stringify(await client.callTool("panelavo_list_sites", {}))).not.toContain("Submit it now");
  });

  it("keeps the connection instructions short enough for every client", () => {
    expect(PANELAVO_INSTRUCTIONS.length).toBeLessThan(2048);
    expect(PANELAVO_INSTRUCTIONS.slice(0, 512)).toContain("panelavo_report_issue right away");
  });

  it("advertises cloud launch only for a verified Panelavo Cloud grant", async () => {
    const ordinary = await connect(createPanelavoMcpServer(actor("user")));
    const cloud = await connect(
      createPanelavoMcpServer(actor("user"), { cloudInterface: true }),
    );
    connected.push(ordinary, cloud);

    expect(toolNames(await ordinary.listTools())).not.toContain(
      "panelavo_prepare_cloud_interface",
    );
    expect(toolNames(await cloud.listTools())).toContain(
      "panelavo_prepare_cloud_interface",
    );
    for (const name of [
      "panelavo_request_cloud_ssh_authorization",
      "panelavo_get_cloud_ssh_authorization",
      "panelavo_revoke_cloud_ssh_authorization",
      "panelavo_prepare_cloud_ssh_command",
    ]) {
      expect(toolNames(await ordinary.listTools())).not.toContain(name);
      expect(toolNames(await cloud.listTools())).toContain(name);
    }
  });

  it("advertises administration only with the approved scope and a live Super Admin role", async () => {
    const ordinary = await connect(createPanelavoMcpServer(actor("super-admin"), { scopes: ["panelavo:access"] }));
    const scopedAdmin = await connect(createPanelavoMcpServer(actor("super-admin"), { scopes: ["panelavo:access", "panelavo:server-admin"] }));
    const scopedManager = await connect(createPanelavoMcpServer(actor("manager"), { scopes: ["panelavo:access", "panelavo:server-admin"] }));
    connected.push(ordinary, scopedAdmin, scopedManager);
    expect(toolNames(await ordinary.listTools())).not.toEqual(expect.arrayContaining(ADMIN_TOOLS));
    expect(toolNames(await scopedManager.listTools())).not.toEqual(expect.arrayContaining(ADMIN_TOOLS));
    expect(toolNames(await scopedAdmin.listTools())).toEqual(expect.arrayContaining(ADMIN_TOOLS));
  });

  it("checks the connection binding before any administration write runs", async () => {
    const client = await connect(createPanelavoMcpServer(actor("super-admin"), { scopes: ["panelavo:access", "panelavo:server-admin"] }));
    connected.push(client);
    const result = await client.callTool("panelavo_manage_user", {
      action: "update",
      username: "requested-user",
      role: "manager",
      status: true,
      sites: ["one.example.test"],
    });

    expect(result.isError).toBe(true);
    expect(mocks.confirmationRequire).toHaveBeenCalledTimes(1);
  });

  it("runs direct file and terminal calls without client elicitation", async () => {
    const client = await connect(createPanelavoMcpServer(actor("admin")));
    connected.push(client);
    for (const [name, input] of [
      ["panelavo_list_files", { domain: "site.example.test" }],
      [
        "panelavo_read_file",
        { domain: "site.example.test", path: "htdocs/site/index.php" },
      ],
      [
        "panelavo_write_file",
        { domain: "site.example.test", name: "test.txt", content: "test" },
      ],
      [
        "panelavo_read_site_log",
        { domain: "site.example.test", name: "php/error.log" },
      ],
      [
        "panelavo_execute_terminal_command",
        { domain: "site.example.test", command: "pwd" },
      ],
      [
        "panelavo_manage_site_section",
        {
          domain: "site.example.test",
          section: "file-manager",
          operation: { action: "list", path: "" },
        },
      ],
    ] as const) {
      const result = await client.callTool(name, input);
      expect(result).toMatchObject({ structuredContent: { success: true } });
      expect(result.isError).not.toBe(true);
    }
    expect(mocks.manageSiteSectionForActor).toHaveBeenCalledWith(
      expect.anything(),
      "site.example.test",
      "terminal",
      { action: "exec", command: "pwd", cwd: undefined },
    );
  });

  it("checks the connection binding before backup recovery reaches the live site writer", async () => {
    const panelActor = actor("admin");
    const client = await connect(createPanelavoMcpServer(panelActor));
    connected.push(client);

    const response = await client.callTool("panelavo_manage_site_section", {
      domain: "site.example.test",
      section: "backups",
      operation: { action: "recover", id: "recovery-123" },
    });

    expect(response.isError).toBe(true);
    expect(mocks.confirmationRequire).toHaveBeenCalledTimes(1);
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });
  it.each(["user", "admin", "manager", "super-admin"] as PanelRole[])(
    "reports the server IP and live %s permissions without changing access",
    async (role) => {
      const client = await connect(createPanelavoMcpServer(actor(role)));
      connected.push(client);
      const response = await client.callTool("panelavo_whoami", {});
      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toMatchObject({
        id: `user-${role}`,
        serverIp: "203.0.113.10",
        role,
        capabilities: {
          readWebsites: true,
          manageWebsites: role !== "user",
          createWebsites: role !== "user",
          hostWebsiteRepairs: role === "super-admin",
        },
      });
    },
  );

  it.each(["user", "admin", "manager", "super-admin"] as PanelRole[])(
    "returns the stable installation and live %s permissions without secrets",
    async (role) => {
      const client = await connect(createPanelavoMcpServer(actor(role)));
      connected.push(client);
      const response = await client.callTool(
        "panelavo_get_installation_identity",
        {},
      );
      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toEqual({
        serverId: "0199c796-9c00-7000-8000-000000000001",
        publicIp: "203.0.113.10",
        version: "0.1.185",
        panelOrigin: "https://panel.example.test",
        accessPolicyProtocol: 1,
        nickname: "Primary",
        uptime: { upSince: 1, recordedSince: 1, percent: { day: 100, week: 100, month: 100 }, outages: [] },
        account: {
          id: `user-${role}`,
          displayName: role,
          panelRole: role,
        },
        permissions: {
          readWebsites: true,
          manageWebsites: role !== "user",
          createWebsites: role !== "user",
          inspectServer: role === "manager" || role === "super-admin",
        },
      });
      expect(response.structuredContent).not.toHaveProperty("token");
      expect(response.structuredContent).not.toHaveProperty("code");
    },
  );

  it("writes new and replacement text through the create-or-replace file operation", async () => {
    const client = await connect(createPanelavoMcpServer(actor("admin")));
    connected.push(client);
    for (const content of ["", "First line\nCafé বাংলা", "Replacement\n"]) {
      const result = await client.callTool("panelavo_write_file", {
        domain: "site.example.test",
        path: "htdocs/site",
        name: "notes.txt",
        content,
      });
      expect(result.isError).not.toBe(true);
      expect(mocks.manageSiteSectionForActor).toHaveBeenLastCalledWith(
        expect.anything(),
        "site.example.test",
        "file-manager",
        {
          action: "upload",
          path: "htdocs/site",
          name: "notes.txt",
          content: Buffer.from(content, "utf8").toString("base64"),
        },
      );
    }
  });

  it("rechecks website access before direct tools execute", async () => {
    const client = await connect(createPanelavoMcpServer(actor("admin")));
    connected.push(client);
    mocks.listSites.mockResolvedValue([]);
    const result = await client.callTool("panelavo_list_files", {
      domain: "site.example.test",
    });
    expect(result.isError).toBe(true);
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });

  it.each([
    ["panelavo_run_site_operation", { domain: "site.example.test", command: "node-install" }],
    ["panelavo_start_site_job", { domain: "site.example.test", timeoutSeconds: 600, job: { kind: "operation", command: "node-install" } }],
  ])("accepts the advertised node-install arguments for %s up to the connection check", async (name, args) => {
    const client = await connect(createPanelavoMcpServer(actor("admin")));
    connected.push(client);
    await client.callTool(name, args);
    expect(mocks.confirmationRequire).toHaveBeenCalledTimes(1);
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });

  it("rejects traversal in direct file tools before calling the service", async () => {
    const client = await connect(createPanelavoMcpServer(actor("admin")));
    connected.push(client);
    const result = await client.callTool("panelavo_read_file", {
      domain: "site.example.test",
      path: "../other-site/.env",
    });
    expect(result.isError).toBe(true);
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });

  it("keeps domain orchestration dedicated and hides raw domain sections", async () => {
    const userTools = await toolsFor("user");
    const adminTools = await toolsFor("admin");

    expect(toolNames(userTools)).toEqual(
      expect.arrayContaining([
        "panelavo_get_site_domains",
        "panelavo_get_site_dns",
      ]),
    );
    expect(toolNames(userTools)).not.toEqual(
      expect.arrayContaining([
        "panelavo_manage_site_domains",
        "panelavo_point_site_dns",
      ]),
    );
    expect(toolNames(adminTools)).toEqual(
      expect.arrayContaining([
        "panelavo_manage_site_domains",
        "panelavo_point_site_dns",
      ]),
    );

    const readSection = tool(userTools, "panelavo_get_site_section");
    const writeSection = tool(adminTools, "panelavo_manage_site_section");
    expect(
      (readSection.inputSchema.properties?.section as { enum?: string[] }).enum,
    ).not.toContain("domains");
    expect(JSON.stringify(writeSection.inputSchema)).not.toContain(
      '"const":"domains"',
    );
  });

  it("publishes uptime and backup automation according to website-write access", async () => {
    const userTools = await toolsFor("user");
    const adminTools = await toolsFor("admin");
    const automationMutations = [
      "panelavo_configure_site_uptime",
      "panelavo_configure_deploy_hooks",
      "panelavo_configure_backup_schedule",
      "panelavo_configure_offsite_backup",
      "panelavo_manage_offsite_backup",
    ];

    expect(toolNames(userTools)).toContain("panelavo_get_site_uptime");
    expect(toolNames(userTools)).not.toContain("panelavo_get_site_automation");
    for (const name of automationMutations)
      expect(toolNames(userTools)).not.toContain(name);

    expect(toolNames(adminTools)).toEqual(
      expect.arrayContaining([
        "panelavo_get_site_uptime",
        "panelavo_get_site_automation",
        ...automationMutations,
      ]),
    );
    expect(
      tool(adminTools, "panelavo_configure_deploy_hooks").annotations,
    ).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(
      tool(adminTools, "panelavo_configure_backup_schedule").annotations,
    ).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(
      tool(adminTools, "panelavo_manage_offsite_backup").annotations,
    ).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  it("publishes a bounded connector-managed artifact chunk action", async () => {
    const adminTools = await toolsFor("admin");
    const chunk = tool(adminTools, "panelavo_upload_artifact_chunk");
    expect(chunk.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(chunk.inputSchema.required).toEqual(
      expect.arrayContaining(["domain", "artifactId", "start", "total", "content"]),
    );
    expect(
      (chunk.inputSchema.properties?.content as { maxLength?: number }).maxLength,
    ).toBe(2_796_204);
    expect(chunk.description).toMatch(/without exposing the MCP bearer token/i);

    const content = Buffer.alloc(2 * 1024 * 1024).toString("base64");
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "panelavo_upload_artifact_chunk",
        arguments: {
          domain: `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(58)}`,
          artifactId: "00000000-0000-4000-8000-000000000000",
          start: 0,
          total: 2 * 1024 * 1024,
          content,
        },
      },
    };
    expect(Buffer.byteLength(JSON.stringify(call))).toBeLessThan(4 * 1024 * 1024);

    const directory = await mkdtemp(join(tmpdir(), "panelavo-max-artifact-chunk-"));
    process.env.PANEL_DATA_DIR = directory;
    const client = await connect(createPanelavoMcpServer(actor("admin")));
    connected.push(client);
    try {
      const result = await client.callTool(
        "panelavo_upload_artifact_chunk",
        call.params.arguments,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        type: "text",
        text: expect.stringMatching(/artifact upload not found/i),
      });
    } finally {
      delete process.env.PANEL_DATA_DIR;
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("MCP in-memory tool delegation", () => {
  const connected: Array<{ close: () => Promise<void> }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.audit.mockResolvedValue(undefined);
    mocks.getServerPublicIp.mockResolvedValue("203.0.113.10");
    mocks.getSiteDomainsForActor.mockResolvedValue({
      meta: { aliases: ["www.example.test"], block: "none" },
      serverIp: "203.0.113.10",
      dns: [],
    });
    mocks.getSiteDnsForActor.mockResolvedValue({
      pointed: true,
      ip: "203.0.113.10",
      serverIp: "203.0.113.10",
      zoneId: "zone-1",
      credentialId: "credential-1",
    });
    mocks.getSiteUptimeForActor.mockResolvedValue({
      config: { enabled: true, intervalMinutes: 5 },
      state: { status: "up" },
    });
    mocks.getSiteDeployHooksForActor.mockResolvedValue({
      hooks: [{ command: "npm-install" }],
    });
    mocks.getSiteBackupAutomationForActor.mockResolvedValue({
      schedule: { enabled: true, frequency: "daily" },
      destination: null,
      remoteBackups: [],
    });
  });

  afterEach(async () => {
    await Promise.all(connected.splice(0).map((client) => client.close()));
  });

  it("invokes dedicated domain, DNS, and uptime reads through shared services", async () => {
    const panelActor = actor("user");
    const client = await connect(createPanelavoMcpServer(panelActor));
    connected.push(client);

    await expect(
      client.callTool("panelavo_get_site_domains", {
        domain: "site.example.test",
      }),
    ).resolves.toMatchObject({
      structuredContent: {
        meta: { aliases: ["www.example.test"] },
        serverIp: "203.0.113.10",
      },
    });
    await expect(
      client.callTool("panelavo_get_site_dns", {
        domain: "www.example.test",
      }),
    ).resolves.toMatchObject({
      structuredContent: { pointed: true, zoneId: "zone-1" },
    });
    await expect(
      client.callTool("panelavo_get_site_uptime", {
        domain: "site.example.test",
      }),
    ).resolves.toMatchObject({
      structuredContent: { state: { status: "up" } },
    });

    expect(mocks.getSiteDomainsForActor).toHaveBeenCalledWith(
      panelActor,
      "site.example.test",
      "203.0.113.10",
    );
    expect(mocks.getSiteDnsForActor).toHaveBeenCalledWith(
      panelActor,
      "www.example.test",
      "203.0.113.10",
    );
    expect(mocks.getSiteUptimeForActor).toHaveBeenCalledWith(
      panelActor,
      "site.example.test",
    );
  });

  it("combines deploy-hook and backup automation reads for a writer", async () => {
    const panelActor = actor("admin");
    const client = await connect(createPanelavoMcpServer(panelActor));
    connected.push(client);

    await expect(
      client.callTool("panelavo_get_site_automation", {
        domain: "site.example.test",
      }),
    ).resolves.toMatchObject({
      structuredContent: {
        deployHooks: { hooks: [{ command: "npm-install" }] },
        backups: {
          schedule: { enabled: true, frequency: "daily" },
          remoteBackups: [],
        },
      },
    });
    expect(mocks.getSiteDeployHooksForActor).toHaveBeenCalledWith(
      panelActor,
      "site.example.test",
    );
    expect(mocks.getSiteBackupAutomationForActor).toHaveBeenCalledWith(
      panelActor,
      "site.example.test",
    );
  });
});
