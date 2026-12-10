import { randomUUID } from "node:crypto";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod4";
import { deployHookCommands } from "@/lib/deploy-hooks";
import { SITE_SECTIONS } from "@/lib/site-sections";
import { createSiteSchema, updateSiteSchema } from "@/schemas/sites";
import { operationCommands, operationFixCommands } from "@/schemas/operations";
import type { PanelActor } from "@/server/auth/site-access";
import {
  accessibleDomainTargetForActor,
  canWriteSites,
  writableSiteForActor,
} from "@/server/auth/site-access";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { administrationToolDefinitions } from "@/server/mcp/administration-tools";
import { registerAccountSshTools } from "@/server/mcp/account-ssh-tools";
import { MCP_SERVER_ADMIN_SCOPE } from "@/server/mcp/scopes";
import { prepareContext } from "@/server/cloud-interface/context";
import {
  requestCloudSshAuthorization,
  getCloudSshAuthorization,
  revokeCloudSshAuthorization,
  prepareCloudSshCommand,
} from "@/server/cloud-ssh";
import { requiresMcpConfirmation } from "@/server/mcp/confirmation-policy";
import {
  createMcpConfirmationManager,
  type McpConfirmationRequest,
} from "@/server/mcp/confirmation";
import {
  beginArtifactUpload,
  completedArtifactPath,
  deleteArtifactUpload,
  getArtifactUpload,
  writeArtifactChunk,
} from "@/server/mcp/artifacts";
import {
  cancelMcpJob,
  getMcpJob,
  listMcpJobs,
  startMcpJob,
} from "@/server/mcp/jobs";
import {
  logLimitSchema,
  logOffsetSchema,
  siteSectionToolSchema,
} from "@/server/mcp/site-section-tool-schema";
import { audit, auditContext } from "@/server/security/log";
import { rateLimit } from "@/server/security/request";
import { getServerPublicIp } from "@/server/network/server-ip";
import { getInstallationIdentity } from "@/server/registration/identity";
import { issueReportSchema, reportPanelavoIssue } from "@/server/feedback/report";
import {
  createLinkedServiceForActor,
  deleteProjectEndpointForActor,
  listLinkedServicesForActor,
  listProjectPortsForActor,
  updateProjectEndpointForActor,
  verifyProjectEndpointForActor,
} from "@/server/sites/linked-service-service";
import {
  getSiteDnsForActor,
  getSiteDomainsForActor,
  manageSiteDomainsForActor,
  pointSiteDnsForActor,
} from "@/server/sites/site-domain-service";
import {
  getSiteBackupAutomationForActor,
  getSiteDeployHooksForActor,
  getSiteUptimeForActor,
  manageSiteOffsiteBackupForActor,
  removeSiteOffsiteDestinationForActor,
  saveSiteBackupScheduleForActor,
  saveSiteDeployHooksForActor,
  saveSiteOffsiteDestinationForActor,
  saveSiteUptimeForActor,
} from "@/server/sites/site-automation-service";
import {
  getSiteSectionForActor,
  manageSiteSectionForActor,
} from "@/server/sites/site-section-service";
import {
  createManagedSite,
  deleteManagedSite,
  getManagedSite,
  getSiteCreationDetails,
  listManagedSites,
  updateManagedSite,
} from "@/server/sites/site-service";
import { getPanelSelfDomain } from "@/server/sites/panel-self";

const domainSchema = z
  .string()
  .min(1)
  .max(253)
  .describe("The website's Panelavo system domain or visible domain.");
const readableSections = SITE_SECTIONS.filter(
  (section) => section !== "domains",
);

const siteDomainOperationToolSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add-alias"),
    domain: domainSchema,
    includeWww: z
      .boolean()
      .optional()
      .describe(
        "Also serve and secure www.<domain>. Defaults to true for recognized apex domains and false for subdomains.",
      ),
  }),
  z.object({ action: z.literal("remove-alias"), domain: domainSchema }),
  z.object({
    action: z.literal("set-www-canonical"),
    domain: domainSchema,
    mode: z.enum(["apex", "www", "both"]),
  }),
  z.object({
    action: z.literal("set-block"),
    block: z.enum(["none", "error", "redirect"]),
    redirectTo: domainSchema.optional(),
  }),
  z.object({
    action: z.literal("issue-ssl"),
    domains: z.array(domainSchema).min(1).max(11),
  }),
  z.object({ action: z.literal("ensure-ssl") }),
]);

const linkedServiceToolSchema = z.object({
  domain: domainSchema.describe("The parent website's system domain."),
  serviceName: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-z][a-z0-9-]*$/)
    .describe("A short label such as api, auth, or worker."),
  targetPort: z
    .number()
    .int()
    .min(1024)
    .max(65535)
    .describe("A loopback port exposed by the parent website's own stack."),
  aliases: z.array(domainSchema).max(10).default([]),
  allowPending: z
    .boolean()
    .default(true)
    .describe(
      "Reserve a stopped port without creating a public proxy; verification activates it later.",
    ),
});

const projectEndpointSchema = z.object({
  domain: domainSchema.describe("The parent project's system domain."),
  endpointDomain: domainSchema.describe(
    "The endpoint system domain returned by Panelavo.",
  ),
});

const updateProjectEndpointToolSchema = projectEndpointSchema.extend({
  targetPort: z.number().int().min(1024).max(65535),
});

const uptimeToolSchema = z.object({
  enabled: z.boolean(),
  intervalMinutes: z.number().int().min(1).max(60),
});

const deployHookToolSchema = z
  .object({
    command: z.enum(deployHookCommands),
    script: z
      .string()
      .regex(/^[A-Za-z0-9:._-]{1,64}$/)
      .optional(),
    name: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,100}$/)
      .optional(),
  })
  .superRefine((value, context) => {
    const needsScript =
      value.command === "node-run" || value.command === "npm-run";
    const needsName = value.command === "pm2-restart-one";
    if (needsScript !== Boolean(value.script))
      context.addIssue({
        code: "custom",
        path: ["script"],
        message: needsScript
          ? "This operation needs a package script."
          : "This operation does not accept a package script.",
      });
    if (needsName !== Boolean(value.name))
      context.addIssue({
        code: "custom",
        path: ["name"],
        message: needsName
          ? "This operation needs a PM2 process name."
          : "This operation does not accept a PM2 process name.",
      });
  });

const backupScheduleToolSchema = z.discriminatedUnion("frequency", [
  z.object({
    enabled: z.boolean(),
    frequency: z.literal("daily"),
    hour: z.number().int().min(0).max(23),
    retention: z.number().int().min(1).max(100),
  }),
  z.object({
    enabled: z.boolean(),
    frequency: z.literal("weekly"),
    hour: z.number().int().min(0).max(23),
    weekday: z.number().int().min(0).max(6),
    retention: z.number().int().min(1).max(100),
  }),
]);

const offsiteDestinationToolSchema = z.object({
  enabled: z.boolean(),
  endpoint: z.string().url().max(500).startsWith("https://"),
  region: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  bucket: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/),
  prefix: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9._/-]*$/),
  accessKeyId: z.string().min(1).max(256),
  secretAccessKey: z
    .string()
    .max(512)
    .default("")
    .describe("Leave empty only when keeping the currently saved secret."),
  forcePathStyle: z.boolean().default(false),
});

const createSiteToolSchema = z.object({
  type: z.enum([
    "php",
    "nodejs",
    "static",
    "python",
    "reverse-proxy",
    "docker",
  ]),
  category: z.string().min(1).max(32),
  aliases: z.array(z.string()).max(10).default([]),
  siteUserPassword: z.string().min(12).max(128),
  label: z.string().max(80).optional(),
  phpVersion: z.string().max(32).optional(),
  vhostTemplate: z.string().max(100).optional(),
  nodeVersion: z.string().max(32).optional(),
  pythonVersion: z.string().max(32).optional(),
  reverseProxyUrl: z.string().max(2048).optional(),
});

const updateSiteToolSchema = z.object({
  domain: domainSchema,
  applicationRootDirectory: z.string().max(200).optional(),
  servingDirectory: z.string().max(200).optional(),
  runtimeVersion: z.string().max(32).optional(),
  appPort: z.number().int().min(1024).max(65535).optional(),
  reverseProxyUrl: z.string().max(2048).optional(),
  label: z.string().max(80).optional(),
});

const artifactIdSchema = z
  .string()
  .uuid()
  .describe("The artifact upload ID returned by Panelavo.");
const MAX_CONNECTOR_ARTIFACT_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_CONNECTOR_ARTIFACT_CHUNK_BASE64 =
  Math.ceil(MAX_CONNECTOR_ARTIFACT_CHUNK_BYTES / 3) * 4;

const jobIdSchema = z
  .string()
  .uuid()
  .describe("The background job ID returned by Panelavo.");

const jobOperationSchema = z
  .object({
    kind: z.literal("operation"),
    command: z.enum(operationCommands).optional(),
    fix: z.enum(operationFixCommands).optional(),
    script: z.string().max(64).optional(),
    name: z.string().max(100).optional(),
  })
  .refine((value) => Boolean(value.command) !== Boolean(value.fix), {
    message: "Choose exactly one operation command or repair.",
  });

const startJobToolSchema = z.object({
  domain: domainSchema,
  timeoutSeconds: z.number().int().min(30).max(1_800).default(1_800),
  job: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("deploy"),
      plan: z.enum(["compose", "node", "static-build", "php", "python"]),
    }),
    z.object({
      kind: z.literal("backup"),
      files: z.boolean().default(true),
      databases: z.array(z.string().max(64)).max(50).optional(),
      note: z.string().max(200).optional(),
    }),
    jobOperationSchema,
  ]),
});

const managedReleasePlanSchema = z.enum([
  "node",
  "static-build",
  "php",
  "python",
]);

const healthPathSchema = z
  .string()
  .min(1)
  .max(500)
  .startsWith("/")
  .regex(/^[^\x00-\x1f\x7f]*$/)
  .describe(
    "A public HTTPS path that must return 2xx or 3xx after activation.",
  );

const requiredReleasePathSchema = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/);

const siteRecoveryActionSchema = z.enum([
  "repair-site-acl",
  "restart-rootless-runtime",
  "recover-rootless-migration",
]);

const datastorePathSchema = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/)
  .describe("A physical LanceDB directory relative to the application root.");

const datastoreTablePatternSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.*?-]+$/)
  .describe("A table-name glob using only * and ? wildcards.");

const datastoreSelectionSchema = {
  include: z
    .array(datastoreTablePatternSchema)
    .max(100)
    .default(["*"])
    .describe("Tables matching at least one include pattern are selected."),
  exclude: z
    .array(datastoreTablePatternSchema)
    .max(100)
    .default([])
    .describe("Matching tables are removed from the selected set."),
};

const datastoreCheckSchema = z.object({
  path: healthPathSchema.describe("A same-site public JSON endpoint."),
  field: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/)
    .describe("A dot-separated numeric field in the JSON response."),
  comparison: z.enum(["equal", "minimum"]),
  expected: z.number().finite().min(0),
});

const beginArtifactUploadToolSchema = z.object({
  domain: domainSchema,
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\\x00]+$/)
    .describe("The archive or artifact filename, without a directory path."),
  expectedBytes: z
    .number()
    .int()
    .min(1)
    .max(2 * 1024 * 1024 * 1024),
  expectedSha256: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .describe(
      "The lowercase or uppercase SHA-256 digest of the complete file.",
    ),
  mediaType: z.string().max(200).optional(),
});

const artifactChunkToolSchema = z.object({
  domain: domainSchema,
  artifactId: artifactIdSchema,
  start: z.number().int().min(0).max(2 * 1024 * 1024 * 1024 - 1),
  total: z.number().int().min(1).max(2 * 1024 * 1024 * 1024),
  content: z
    .string()
    .min(4)
    .max(MAX_CONNECTOR_ARTIFACT_CHUNK_BASE64)
    .describe("One binary chunk encoded as canonical base64 (maximum 2 MiB decoded)."),
});

function decodeArtifactChunk(content: string) {
  if (
    content.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(content)
  )
    throw new AppError(
      "INVALID_REQUEST",
      "Artifact chunk content must be canonical base64.",
      400,
    );
  const bytes = Buffer.from(content, "base64");
  if (
    bytes.length < 1 ||
    bytes.length > MAX_CONNECTOR_ARTIFACT_CHUNK_BYTES ||
    bytes.toString("base64") !== content
  )
    throw new AppError(
      "INVALID_REQUEST",
      "Artifact chunks must contain between 1 byte and 2 MiB of canonical base64 data.",
      400,
    );
  return bytes;
}

// Compact JSON: the text copy exists for clients without structured content,
// and indentation only adds tokens for the AI reading it.
function result(value: unknown) {
  const structured =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { result: value };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: structured,
  };
}

async function requireSiteActionConfirmation(
  actor: PanelActor,
  confirmation: ReturnType<typeof createMcpConfirmationManager>,
  request: McpConfirmationRequest & { domain: string },
) {
  await writableSiteForActor(actor, request.domain);
  if (!requiresMcpConfirmation(request.tool, request.arguments))
    return undefined;
  return confirmation.require(request);
}

async function runTool<T>(
  actor: PanelActor,
  name: string,
  target: { type: string; id?: string },
  details: Record<string, unknown>,
  work: () => Promise<T>,
) {
  try {
    const value = await work();
    await audit(
      "mcp.tool.called",
      "success",
      auditContext({
        actor: actor.user,
        target,
        details: {
          tool: name,
          credentialId: actor.credentialId,
          ...details,
        },
      }),
    );
    return result(value);
  } catch (error) {
    await audit(
      "mcp.tool.called",
      "failure",
      auditContext({
        actor: actor.user,
        target,
        error,
        details: {
          tool: name,
          credentialId: actor.credentialId,
          ...details,
        },
      }),
    );
    throw error;
  }
}

type OperationSectionData = {
  plan?: { id?: string; status?: string };
  groups?: Array<{
    actions?: Array<{ id?: string; status?: string }>;
  }>;
  checks?: Array<{ fix?: { id?: string; status?: string } }>;
  preflight?: {
    status?: string;
    checks?: Array<{ fix?: { id?: string; status?: string } }>;
  };
};

function assertReadyOperation(
  data: unknown,
  kind: "plan" | "command" | "fix",
  id: string,
) {
  const operations = data as OperationSectionData;
  if (kind === "plan") {
    if (operations.plan?.id !== id || operations.plan?.status !== "ready")
      throw new AppError(
        "INVALID_REQUEST",
        `The ${id} deployment plan is not currently ready. Inspect Operations and resolve its blockers first.`,
        409,
      );
    return;
  }
  const action =
    kind === "fix"
      ? [...(operations.preflight?.checks ?? []), ...(operations.checks ?? [])]
          .map((check) => check.fix)
          .find((candidate) => candidate?.id === id)
      : (operations.groups ?? [])
          .flatMap((group) => group.actions ?? [])
          .find((candidate) => candidate.id === id);
  if (action?.status !== "ready")
    throw new AppError(
      "INVALID_REQUEST",
      `The ${id} operation is not currently ready. Inspect Operations and resolve its blockers first.`,
      409,
    );
}

export function createPanelavoMcpServer(
  actor: PanelActor,
  options: { cloudInterface?: boolean; scopes?: readonly string[] } = {},
) {
  const confirmationManager = createMcpConfirmationManager(actor);
  const server = new McpServer(
    { name: "Panelavo", version: "1.0.0" },
    {
      instructions:
        "Manage only resources allowed by this signed-in Panelavo user's live permissions and approved OAuth scopes. Inspect before changing and prefer a backup before deployment. Run Allowed actions carefully without asking again. Never run Blocked actions. When Panelavo marks an action Ask, ask the user in chat and invoke it only after the user approves; if the user's intent is unclear, ask before changing anything. Password, MFA, recovery and invitation secrets stay browser-only. When useful, use panelavo_report_issue to submit an observed Panelavo bug, limitation or improvement suggestion, unless the user opts out. Send only concise sanitized findings, never credentials, customer data, raw logs, files or conversation transcripts. Expected permission or setup boundaries are not bugs; never bypass them. Avoid duplicate reports and retry loops, continue the original task, and claim a report was filed only after receiving its reportId.",
      requestState: { verify: confirmationManager.verifyRequestState },
    },
  );
  const canWrite = canWriteSites(actor.user);
  const hasAdminScope = options.scopes?.includes(MCP_SERVER_ADMIN_SCOPE) === true;

  server.registerTool(
    "panelavo_report_issue",
    {
      title: "Report a Panelavo issue or suggestion",
      description:
        "Send a concise sanitized bug report, Panelavo limitation or improvement suggestion to the Panelavo Cloud owner. Available to every signed-in role; this submits feedback and never changes websites. Requires this installation's existing Cloud registration. Do not include credentials, customer data, raw logs, files or conversations. Submit at your discretion unless the user opts out; avoid duplicates and continue the original task. A returned reportId confirms receipt.",
      inputSchema: issueReportSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => runTool(
      actor,
      "panelavo_report_issue",
      { type: "feedback" },
      { category: input.category },
      () => reportPanelavoIssue(actor, input),
    ),
  );

  registerAccountSshTools(server, actor, {
    hasAdminScope,
    confirmationManager,
  });

  if (actor.user.panelRole === "super-admin" && hasAdminScope) {
    const registerAdminTool = server.registerTool.bind(server) as unknown as (
      name: string,
      config: Record<string, unknown>,
      callback: (input: unknown, context: ServerContext) => Promise<unknown>,
    ) => unknown;
    for (const tool of administrationToolDefinitions) {
      registerAdminTool(tool.name, {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema as never,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: "destructive" in tool && tool.destructive === true,
          idempotentHint: tool.readOnly,
          openWorldHint: !tool.readOnly,
        },
      }, async (input: unknown, context) => {
        if (!tool.readOnly) {
          const confirmation = await confirmationManager.require({
            context,
            tool: tool.name,
            arguments: input,
            message: `Allow the AI assistant to run ${tool.title} on this server? Review the exact arguments before approving:\n${JSON.stringify(input, null, 2)}`,
            ...(tool.name === "panelavo_manage_user" && (input as { action?: string }).action === "delete"
              ? { confirmationPhrase: (input as { username: string }).username }
              : {}),
          });
          if (confirmation) return confirmation;
        }
        const execute = tool.run as (currentActor: PanelActor, value: unknown) => Promise<unknown>;
        return runTool(actor, tool.name, { type: "server-administration" }, {}, () => execute(actor, input));
      });
    }
  }

  if (options.cloudInterface) {
    const idInput = z.object({ id: z.string().uuid() });
    const cloudSshTools = [
      {
        name: "panelavo_request_cloud_ssh_authorization",
        title: "Request optional Cloud SSH access",
        description: "Prepare a website-scoped Cloud SSH request. A signed-in user must separately approve the exact public key and website on this server before any key is installed.",
        schema: z.object({
          domain: domainSchema,
          publicKey: z.string().min(40).max(512),
          connectionId: z.string().uuid(),
          cloudAccountId: z.string().uuid(),
          cloudUsername: z.string().min(1).max(160),
        }),
        run: (input: unknown) => requestCloudSshAuthorization(actor, input),
        readOnly: false,
      },
      {
        name: "panelavo_get_cloud_ssh_authorization",
        title: "Inspect my Cloud SSH authorization",
        description: "Return only this connection's Cloud SSH authorization status, fixed transport user and pinned server host public key. No private key or credential is returned.",
        schema: idInput,
        run: (input: unknown) => getCloudSshAuthorization(actor, input),
        readOnly: true,
      },
      {
        name: "panelavo_revoke_cloud_ssh_authorization",
        title: "Revoke my Cloud SSH authorization",
        description: "Disable this connection's optional Cloud SSH authorization and remove its constrained public key.",
        schema: idInput,
        run: (input: unknown) => revokeCloudSshAuthorization(actor, input),
        readOnly: false,
      },
      {
        name: "panelavo_prepare_cloud_ssh_command",
        title: "Prepare one authorized Cloud SSH command",
        description: "Recheck this local user's live website-write access and create a short-lived one-use SSH command nonce. The SSH gate checks the authorization and permissions again before running it as the website user.",
        schema: z.object({ id: z.string().uuid(), command: z.string().min(1).max(4000), cwd: z.string().max(512).optional() }),
        run: (input: unknown) => prepareCloudSshCommand(actor, input),
        readOnly: false,
      },
    ];
    for (const tool of cloudSshTools) {
      server.registerTool(tool.name, {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema,
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, idempotentHint: tool.readOnly, openWorldHint: false },
      }, async (input: unknown) => runTool<unknown>(actor, tool.name, { type: "account", id: actor.user.id }, {}, () => tool.run(input)));
    }
  }

  server.registerTool(
    "panelavo_get_installation_identity",
    {
      title: "Identify this Panelavo installation",
      description:
        "Return this server's stable Panelavo installation identity, verified public address, current version, conversational access-policy protocol, and the authenticated account's live basic permissions. This never returns registration codes, reporting tokens, passwords, or website data.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      runTool(
        actor,
        "panelavo_get_installation_identity",
        { type: "installation" },
        {},
        async () => ({
          ...(await getInstallationIdentity()),
          account: {
            id: actor.user.id,
            displayName: actor.user.displayName ?? actor.user.username,
            panelRole: actor.user.panelRole,
          },
          permissions: {
            readWebsites: true,
            manageWebsites: canWrite,
            createWebsites: actor.user.canCreateSites,
            inspectServer:
              actor.user.panelRole === "manager" ||
              actor.user.panelRole === "super-admin",
          },
        }),
      ),
  );

  if (options.cloudInterface)
    server.registerTool(
      "panelavo_prepare_cloud_interface",
      {
        title: "Open this server in Panelavo Cloud",
        description:
          "Create a short-lived, one-use launch link for this server's full Panelavo interface inside panelavo.cloud. Login with Panelavo requires a separately approved local account link; local login and MFA remain available. No password, session, or server credential is returned.",
        inputSchema: z.object({
          cloudBinding: z
            .string()
            .regex(/^[a-fA-F0-9]{64}$/)
            .describe(
              "The 64-character server binding supplied by panelavo.cloud.",
            ),
          connectionId: z.string().uuid().optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ cloudBinding, connectionId }) =>
        runTool(
          actor,
          "panelavo_prepare_cloud_interface",
          { type: "account", id: actor.user.id },
          {},
          () => prepareContext(actor, cloudBinding, connectionId),
        ),
    );

  server.registerTool(
    "panelavo_whoami",
    {
      title: "Show my Panelavo access",
      description:
        "Show the server IP, stable account ID, live Panelavo role, and effective website capabilities for this connection.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      runTool(
        actor,
        "panelavo_whoami",
        { type: "account", id: actor.user.id },
        {},
        async () => ({
          id: actor.user.id,
          serverIp: await getServerPublicIp(),
          username: actor.user.username,
          displayName: actor.user.displayName,
          role: actor.user.panelRole,
          capabilities: {
            readWebsites: true,
            manageWebsites: canWrite,
            createWebsites: actor.user.canCreateSites,
            hostWebsiteRepairs: actor.user.panelRole === "super-admin",
          },
        }),
      ),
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
    async () =>
      runTool(
        actor,
        "panelavo_list_sites",
        { type: "websites" },
        {},
        async () => ({
          sites: await listManagedSites(actor),
        }),
      ),
  );

  server.registerTool(
    "panelavo_get_site",
    {
      title: "Inspect a website",
      description:
        "Get the current Panelavo details for one accessible website.",
      inputSchema: z.object({ domain: domainSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      runTool(
        actor,
        "panelavo_get_site",
        { type: "site", id: domain },
        {},
        () => getManagedSite(actor, domain),
      ),
  );

  server.registerTool(
    "panelavo_get_site_section",
    {
      title: "Inspect a website area",
      description:
        "Read a website area: operations, vhost, databases, certificates, security, access users, files, Git, environment, terminal context, backups, cron jobs, or logs. Use the dedicated website-domains tool for domains, DNS, and SSL state. Environment values require website-write access.",
      inputSchema: z.object({
        domain: domainSchema,
        section: z.enum(readableSections),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain, section }) =>
      runTool(
        actor,
        "panelavo_get_site_section",
        { type: "site", id: domain },
        { section },
        () => getSiteSectionForActor(actor, domain, section),
      ),
  );

  server.registerTool(
    "panelavo_get_site_domains",
    {
      title: "Inspect website domains",
      description:
        "Show a website's system domain, visible aliases, system-domain redirect or block policy, public DNS status, and server IP.",
      inputSchema: z.object({ domain: domainSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain }) =>
      runTool(
        actor,
        "panelavo_get_site_domains",
        { type: "site", id: domain },
        {},
        async () =>
          getSiteDomainsForActor(actor, domain, await getServerPublicIp()),
      ),
  );

  server.registerTool(
    "panelavo_get_site_dns",
    {
      title: "Inspect website DNS",
      description:
        "Check public DNS and available Cloudflare connection details for one system domain or visible alias belonging to an accessible website.",
      inputSchema: z.object({ domain: domainSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain }) =>
      runTool(
        actor,
        "panelavo_get_site_dns",
        { type: "domain", id: domain },
        {},
        async () =>
          getSiteDnsForActor(actor, domain, await getServerPublicIp()),
      ),
  );

  server.registerTool(
    "panelavo_list_linked_services",
    {
      title: "List project endpoints (legacy name)",
      description:
        "Compatibility alias that lists project endpoints attached to an accessible parent website, including pending state, domains, aliases, selected port, and live visibility.",
      inputSchema: z.object({ domain: domainSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      runTool(
        actor,
        "panelavo_list_linked_services",
        { type: "site", id: domain },
        {},
        () => listLinkedServicesForActor(actor, domain),
      ),
  );

  server.registerTool(
    "panelavo_get_site_uptime",
    {
      title: "Inspect website uptime",
      description:
        "Show an accessible website's uptime-check settings and latest persisted health state.",
      inputSchema: z.object({ domain: domainSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain }) =>
      runTool(
        actor,
        "panelavo_get_site_uptime",
        { type: "site", id: domain },
        {},
        () => getSiteUptimeForActor(actor, domain),
      ),
  );

  if (actor.user.canCreateSites) {
    server.registerTool(
      "panelavo_get_site_creation_options",
      {
        title: "Show website creation choices",
        description:
          "Get the live categories, runtimes, templates, base domain, and next IDs available before creating a website.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () =>
        runTool(
          actor,
          "panelavo_get_site_creation_options",
          { type: "websites" },
          {},
          () => getSiteCreationDetails(actor),
        ),
    );

    server.registerTool(
      "panelavo_create_site",
      {
        title: "Create a website",
        description:
          "Create a Panelavo website using a live creation option. Panelavo allocates its system domain, site user, and port, then configures aliases and SSL.",
        inputSchema: createSiteToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (input) =>
        runTool(
          actor,
          "panelavo_create_site",
          { type: "websites" },
          { siteType: input.type },
          () => {
            rateLimit(`mcp:site-create:${actor.user.id}`, 5, 10 * 60_000);
            return createManagedSite(actor, createSiteSchema.parse(input));
          },
        ),
    );
  }

  if (canWrite) {
    server.registerTool(
      "panelavo_list_project_ports",
      {
        title: "List project endpoint ports",
        description:
          "List available high loopback ports currently proven to belong to a writable project's Unix user or rootless Docker boundary. Foreign, publicly bound, and already reserved listeners are omitted.",
        inputSchema: z.object({ domain: domainSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain }) =>
        runTool(
          actor,
          "panelavo_list_project_ports",
          { type: "site", id: domain },
          {},
          () => listProjectPortsForActor(actor, domain),
        ),
    );

    async function commonSectionCall(
      tool: string,
      domain: string,
      section: "file-manager" | "logs" | "actions",
      operation: Record<string, unknown>,
    ) {
      const parsed = siteSectionToolSchema.parse({
        domain,
        section,
        operation,
      });
      return runTool(
        actor,
        tool,
        { type: "site", id: domain },
        { section, action: operation.action },
        async () => {
          await writableSiteForActor(actor, domain);
          if (section === "actions") {
            assertReadyOperation(
              await getSiteSectionForActor(actor, domain, "actions"),
              "command",
              String(operation.command),
            );
          }
          return manageSiteSectionForActor(
            actor,
            domain,
            parsed.section,
            parsed.operation,
          );
        },
      );
    }

    const commonPath = z
      .string()
      .max(4096)
      .describe(
        "Path relative to the website user's home, as returned by File Manager. An empty or omitted folder path means the website user’s home.",
      );
    server.registerTool(
      "panelavo_list_files",
      {
        title: "List website files",
        description:
          "List a website folder directly, without a terminal command or extra confirmation. Requires current website-write access.",
        inputSchema: z.object({
          domain: domainSchema,
          path: commonPath.default(""),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, path }) =>
        commonSectionCall("panelavo_list_files", domain, "file-manager", {
          action: "list",
          path,
        }),
    );

    server.registerTool(
      "panelavo_read_file",
      {
        title: "Read a website file",
        description:
          "Read a contained website file directly. Use base64 encoding for binary data. Requires current website-write access; file content is not recorded in the audit log.",
        inputSchema: z.object({
          domain: domainSchema,
          path: commonPath.min(1),
          encoding: z.literal("base64").optional(),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, path, encoding }) =>
        commonSectionCall("panelavo_read_file", domain, "file-manager", {
          action: "read",
          path,
          encoding,
        }),
    );

    server.registerTool(
      "panelavo_write_file",
      {
        title: "Write a website text file",
        description:
          "Create or replace a text file in the selected website folder using explicit filename and content. Preserves the existing File Manager path, size and permission checks. Back up an existing file before replacing it.",
        inputSchema: z.object({
          domain: domainSchema,
          path: commonPath.default(""),
          name: z.string().min(1).max(255),
          content: z.string().max(5 * 1024 * 1024),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, path, name, content }) =>
        commonSectionCall("panelavo_write_file", domain, "file-manager", {
          action: "upload",
          path,
          name,
          content: Buffer.from(content, "utf8").toString("base64"),
        }),
    );

    server.registerTool(
      "panelavo_upload_file",
      {
        title: "Upload a website file",
        description:
          "Upload a file of up to 64 MiB directly to a website folder using base64 content. For larger releases use the resumable artifact upload tools. The existing file, if any, is replaced.",
        inputSchema: z.object({
          domain: domainSchema,
          path: commonPath.default(""),
          name: z.string().min(1).max(255),
          content: z.string().max(89_478_488).describe("Base64 file content."),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, path, name, content }) =>
        commonSectionCall("panelavo_upload_file", domain, "file-manager", {
          action: "upload",
          path,
          name,
          content,
        }),
    );

    server.registerTool(
      "panelavo_read_site_log",
      {
        title: "Read a website log",
        description:
          "Read one website log without clearing it. Use a name from the website logs section: a file in ~/logs, or .pm2/<file> for a PM2 log. Returns at most 512 KiB, the newest part by default, with byte positions start, end and size; truncated means older entries exist. To read further back, pass offset = max(0, start - 524288) and limit = start - offset.",
        inputSchema: z.object({
          domain: domainSchema,
          name: commonPath.min(1),
          offset: logOffsetSchema.optional(),
          limit: logLimitSchema.optional(),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, name, offset, limit }) =>
        commonSectionCall("panelavo_read_site_log", domain, "logs", {
          action: "read",
          name,
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
        }),
    );

    server.registerTool(
      "panelavo_restart_site",
      {
        title: "Restart a website application",
        description:
          "Restart the site's own PM2 application or rootless Docker Compose project. Select the runtime shown as ready in Operations. Rechecks preflight and runs the server-owned restart plan as the site user.",
        inputSchema: z.object({
          domain: domainSchema,
          runtime: z.enum(["pm2", "compose"]),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ domain, runtime }) =>
        commonSectionCall("panelavo_restart_site", domain, "actions", {
          action: "run",
          command: runtime + "-restart",
        }),
    );

    server.registerTool(
      "panelavo_begin_artifact_upload",
      {
        title: "Begin a resumable artifact upload",
        description:
          "Create a 24-hour upload session for a writable website, up to 2 GiB. Connector callers continue with panelavo_upload_artifact_chunk; clients that control their own MCP credential may use raw Content-Range PUT requests. Panelavo resumes from the reported offset and accepts the artifact only after its complete SHA-256 checksum matches.",
        inputSchema: beginArtifactUploadToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ domain, ...input }) =>
        runTool(
          actor,
          "panelavo_begin_artifact_upload",
          { type: "site", id: domain },
          { bytes: input.expectedBytes },
          async () => {
            await writableSiteForActor(actor, domain);
            const upload = await beginArtifactUpload(actor, {
              domain,
              ...input,
            });
            const self = getPanelSelfDomain();
            return {
              ...upload,
              uploadUrl: self
                ? `https://${self}${upload.uploadPath}`
                : upload.uploadPath,
            };
          },
        ),
    );

    server.registerTool(
      "panelavo_get_artifact_upload",
      {
        title: "Inspect an artifact upload",
        description:
          "Return the accepted byte offset, checksum status, expiry, and resumable upload URL for an MCP artifact.",
        inputSchema: z.object({ artifactId: artifactIdSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ artifactId }) =>
        runTool(
          actor,
          "panelavo_get_artifact_upload",
          { type: "artifact", id: artifactId },
          {},
          async () => {
            const upload = await getArtifactUpload(actor, artifactId);
            await writableSiteForActor(actor, upload.domain);
            const self = getPanelSelfDomain();
            return {
              ...upload,
              uploadUrl: self
                ? `https://${self}${upload.uploadPath}`
                : upload.uploadPath,
            };
          },
        ),
    );

    server.registerTool(
      "panelavo_upload_artifact_chunk",
      {
        title: "Upload an artifact chunk",
        description:
          "Upload one connector-managed base64 chunk to an artifact session without exposing the MCP bearer token. Begin the upload first, send at most 2 MiB decoded per call at the exact reported offset, and continue until Panelavo verifies the complete SHA-256 checksum.",
        inputSchema: artifactChunkToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ domain, artifactId, start, total, content }) =>
        runTool(
          actor,
          "panelavo_upload_artifact_chunk",
          { type: "site", id: domain },
          { artifactId, start, total },
          async () => {
            const bytes = decodeArtifactChunk(content);
            const upload = await getArtifactUpload(actor, artifactId);
            if (upload.domain !== domain.toLowerCase())
              throw new AppError(
                "INVALID_REQUEST",
                "This artifact upload belongs to a different website.",
                400,
              );
            await writableSiteForActor(actor, upload.domain);
            return writeArtifactChunk(actor, artifactId, {
              start,
              end: start + bytes.length - 1,
              total,
              contentLength: bytes.length,
              body: (async function* () {
                yield bytes;
              })(),
            });
          },
        ),
    );

    server.registerTool(
      "panelavo_delete_artifact_upload",
      {
        title: "Delete an artifact upload",
        description:
          "Delete one temporary MCP artifact without changing website files or releases.",
        inputSchema: z.object({ artifactId: artifactIdSchema }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ artifactId }) =>
        runTool(
          actor,
          "panelavo_delete_artifact_upload",
          { type: "artifact", id: artifactId },
          {},
          async () => {
            const upload = await getArtifactUpload(actor, artifactId);
            await writableSiteForActor(actor, upload.domain);
            return deleteArtifactUpload(actor, artifactId);
          },
        ),
    );

    server.registerTool(
      "panelavo_start_site_job",
      {
        title: "Start a background website job",
        description:
          "Queue a long deployment, backup, or allow-listed operation and return immediately with a job ID. Inspect progress and lifecycle logs with the job-status tool; cancellation stops the complete privileged process group.",
        inputSchema: startJobToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain, timeoutSeconds, job }, context) => {
        const label =
          job.kind === "deploy"
            ? `${job.plan} deployment`
            : job.kind === "backup"
              ? "backup"
              : String(job.fix ?? job.command);
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_start_site_job",
            arguments: { domain, timeoutSeconds, job },
            message: `Allow the AI assistant to start the ${label} background job for ${domain}? It may change or restart the live website and will be stopped after ${timeoutSeconds} seconds if unfinished.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_start_site_job",
          { type: "site", id: domain },
          { kind: job.kind, timeoutSeconds },
          async () => {
            await writableSiteForActor(actor, domain);
            return startMcpJob(
              actor,
              { domain, kind: label, timeoutSeconds },
              async ({ operationId, signal, log }) => {
                if (job.kind === "deploy") {
                  await log("Checking the live Operations preflight.");
                  assertReadyOperation(
                    await getSiteSectionForActor(actor, domain, "actions"),
                    "plan",
                    job.plan,
                  );
                  await log(`Running the server-owned ${job.plan} plan.`);
                  return manageSiteSectionForActor(
                    actor,
                    domain,
                    "actions",
                    { action: "deploy", plan: job.plan },
                    { operationId, signal },
                  );
                }
                if (job.kind === "backup") {
                  await log("Creating the atomic local website snapshot.");
                  return manageSiteSectionForActor(
                    actor,
                    domain,
                    "backups",
                    { action: "create", ...job },
                    { operationId, signal },
                  );
                }
                const selected = job.fix ?? job.command!;
                await log("Checking that the requested operation is ready.");
                assertReadyOperation(
                  await getSiteSectionForActor(actor, domain, "actions"),
                  job.fix ? "fix" : "command",
                  selected,
                );
                await log(`Running the allow-listed ${selected} operation.`);
                return manageSiteSectionForActor(
                  actor,
                  domain,
                  "actions",
                  job.fix
                    ? { action: "fix", fix: job.fix }
                    : {
                        action: "run",
                        command: job.command,
                        script: job.script,
                        name: job.name,
                      },
                  { operationId, signal },
                );
              },
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_get_site_job",
      {
        title: "Inspect a background website job",
        description:
          "Return one background job's status, bounded lifecycle logs, result summary, timeout, and error without waiting for it to finish.",
        inputSchema: z.object({ jobId: jobIdSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ jobId }) =>
        runTool(
          actor,
          "panelavo_get_site_job",
          { type: "job", id: jobId },
          {},
          async () => {
            const job = await getMcpJob(actor, jobId);
            await writableSiteForActor(actor, job.domain);
            return job;
          },
        ),
    );

    server.registerTool(
      "panelavo_list_site_jobs",
      {
        title: "List background website jobs",
        description:
          "List the current MCP credential's recent background jobs for one writable website.",
        inputSchema: z.object({ domain: domainSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain }) =>
        runTool(
          actor,
          "panelavo_list_site_jobs",
          { type: "site", id: domain },
          {},
          async () => {
            await writableSiteForActor(actor, domain);
            return listMcpJobs(actor, domain);
          },
        ),
    );

    server.registerTool(
      "panelavo_cancel_site_job",
      {
        title: "Cancel a background website job",
        description:
          "Request cancellation of one active background job. Panelavo kills the complete broker process group so child builds and deployment commands do not continue invisibly.",
        inputSchema: z.object({ jobId: jobIdSchema }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ jobId }, context) => {
        const job = await getMcpJob(actor, jobId);
        await writableSiteForActor(actor, job.domain);
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain: job.domain,
            tool: "panelavo_cancel_site_job",
            arguments: { jobId },
            message: `Cancel the active ${job.kind} job for ${job.domain}? Its complete server process group will be stopped.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_cancel_site_job",
          { type: "job", id: jobId },
          { domain: job.domain },
          () => cancelMcpJob(actor, jobId),
        );
      },
    );

    server.registerTool(
      "panelavo_list_site_releases",
      {
        title: "List managed website releases",
        description:
          "List versioned artifact releases for one writable website and identify the active atomic release pointer.",
        inputSchema: z.object({ domain: domainSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain }) =>
        runTool(
          actor,
          "panelavo_list_site_releases",
          { type: "site", id: domain },
          {},
          async () => {
            const { client } = await writableSiteForActor(actor, domain);
            return client.manageSiteRelease(actor.cloudPanel, domain, {
              action: "list",
            });
          },
        ),
    );

    server.registerTool(
      "panelavo_deploy_artifact_release",
      {
        title: "Deploy an atomic artifact release",
        description:
          "Stage a completed tar.gz artifact as a versioned code release, validate required paths and the selected server-owned deployment plan, atomically activate it, verify a public HTTPS health path, and automatically restore the previous release on failure. Existing environment files are preserved. Docker Compose is intentionally excluded until its bind mounts can use the data-aware contract.",
        inputSchema: z.object({
          domain: domainSchema,
          artifactId: artifactIdSchema,
          stripComponents: z.union([z.literal(0), z.literal(1)]).default(0),
          plan: managedReleasePlanSchema,
          requiredPaths: z.array(requiredReleasePathSchema).max(20).default([]),
          healthPath: healthPathSchema.default("/"),
          timeoutSeconds: z.number().int().min(30).max(1_800).default(1_800),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (
        {
          domain,
          artifactId,
          stripComponents,
          plan,
          requiredPaths,
          healthPath,
          timeoutSeconds,
        },
        context,
      ) => {
        const upload = await getArtifactUpload(actor, artifactId);
        if (upload.domain !== domain.toLowerCase())
          throw new AppError(
            "INVALID_REQUEST",
            "That artifact belongs to a different website.",
            409,
          );
        await writableSiteForActor(actor, domain);
        const argumentsValue = {
          domain,
          artifactId,
          stripComponents,
          plan,
          requiredPaths,
          healthPath,
          timeoutSeconds,
        };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_deploy_artifact_release",
            arguments: argumentsValue,
            message: `Deploy artifact ${upload.name} to ${domain} with an atomic ${plan} release and require ${healthPath} to stay healthy? Panelavo will automatically restore the previous release if deployment or health verification fails.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_deploy_artifact_release",
          { type: "site", id: domain },
          { artifactId, plan },
          async () => {
            const currentUpload = await getArtifactUpload(actor, artifactId);
            if (currentUpload.domain !== domain.toLowerCase())
              throw new AppError(
                "INVALID_REQUEST",
                "That artifact belongs to a different website.",
                409,
              );
            const { client } = await writableSiteForActor(actor, domain);
            const releaseId = randomUUID();
            return startMcpJob(
              actor,
              {
                domain,
                kind: `atomic ${plan} artifact release`,
                timeoutSeconds,
              },
              async ({ operationId, signal, log }) => {
                await log(
                  "Validating and staging the checksum-bound artifact.",
                );
                const value = await client.manageSiteRelease(
                  actor.cloudPanel,
                  domain,
                  {
                    action: "deploy",
                    artifactPath: completedArtifactPath(currentUpload),
                    artifactName: currentUpload.name,
                    expectedSha256: currentUpload.expectedSha256,
                    releaseId,
                    stripComponents,
                    plan,
                    requiredPaths,
                    healthPath,
                  },
                  { operationId, signal },
                );
                await log(
                  "The release passed its deployment and HTTPS health gates.",
                );
                return value;
              },
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_rollback_site_release",
      {
        title: "Roll back a managed website release",
        description:
          "Atomically activate one earlier managed release, rerun its server-owned deployment plan, verify its public HTTPS health path, and restore the current release if the rollback target fails.",
        inputSchema: z.object({
          domain: domainSchema,
          releaseId: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
          plan: managedReleasePlanSchema,
          healthPath: healthPathSchema.default("/"),
          timeoutSeconds: z.number().int().min(30).max(1_800).default(1_800),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (
        { domain, releaseId, plan, healthPath, timeoutSeconds },
        context,
      ) => {
        const { client } = await writableSiteForActor(actor, domain);
        const releases = (await client.manageSiteRelease(
          actor.cloudPanel,
          domain,
          { action: "list" },
        )) as { items?: Array<{ id?: string; current?: boolean }> };
        const target = releases.items?.find((item) => item.id === releaseId);
        if (!target || target.current)
          throw new AppError(
            "INVALID_REQUEST",
            target?.current
              ? "That release is already active."
              : "Choose a release returned by the release-list tool.",
            409,
          );
        const argumentsValue = {
          domain,
          releaseId,
          plan,
          healthPath,
          timeoutSeconds,
        };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_rollback_site_release",
            arguments: argumentsValue,
            message: `Roll ${domain} back to release ${releaseId}, rerun the ${plan} plan, and require ${healthPath} to pass? Panelavo will restore the current release if the target fails.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_rollback_site_release",
          { type: "site", id: domain },
          { releaseId, plan },
          () =>
            startMcpJob(
              actor,
              { domain, kind: `rollback to ${releaseId}`, timeoutSeconds },
              async ({ operationId, signal, log }) => {
                await log(
                  "Validating the rollback target and deployment plan.",
                );
                const value = await client.manageSiteRelease(
                  actor.cloudPanel,
                  domain,
                  { action: "rollback", releaseId, plan, healthPath },
                  { operationId, signal },
                );
                await log("The rollback target passed its HTTPS health gate.");
                return value;
              },
            ),
        );
      },
    );

    server.registerTool(
      "panelavo_diagnose_site_proxy",
      {
        title: "Diagnose a website proxy",
        description:
          "Run Panelavo's bounded upstream check against the exact reverse-proxy URL configured in CloudPanel. No browser-supplied URL or shell command is accepted.",
        inputSchema: z.object({ domain: domainSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ domain }) =>
        runTool(
          actor,
          "panelavo_diagnose_site_proxy",
          { type: "site", id: domain },
          {},
          async () => {
            const { client } = await writableSiteForActor(actor, domain);
            return client.manageSiteRecovery(actor.cloudPanel, domain, {
              action: "diagnose-proxy",
            });
          },
        ),
    );

    server.registerTool(
      "panelavo_run_site_recovery",
      {
        title: "Run a controlled website recovery",
        description:
          "Run one strict allow-listed recovery: reapply the site-user ACL invariant, restart only this site's private rootless Docker runtime, or recover a journaled rootful-to-rootless migration. Migration recovery remains live Super Admin-only in the broker.",
        inputSchema: z.object({
          domain: domainSchema,
          action: siteRecoveryActionSchema,
          timeoutSeconds: z.number().int().min(30).max(1_800).default(1_800),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ domain, action, timeoutSeconds }, context) => {
        await writableSiteForActor(actor, domain);
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_run_site_recovery",
            arguments: { domain, action, timeoutSeconds },
            message: `Allow Panelavo to run the controlled ${action} recovery for ${domain}? The root broker will reject this unless the live role and site state permit that exact operation.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_run_site_recovery",
          { type: "site", id: domain },
          { action },
          async () => {
            const { client } = await writableSiteForActor(actor, domain);
            return startMcpJob(
              actor,
              { domain, kind: action, timeoutSeconds },
              async ({ operationId, signal, log }) => {
                await log(
                  `Running the allow-listed ${action} broker recovery.`,
                );
                const value = await client.manageSiteRecovery(
                  actor.cloudPanel,
                  domain,
                  { action },
                  { operationId, signal },
                );
                await log("The controlled recovery finished.");
                return value;
              },
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_inspect_lancedb",
      {
        title: "Inspect a LanceDB datastore",
        description:
          "Inventory valid LanceDB table directories and Panelavo selective snapshots inside one writable Docker website. The path stays physically inside the configured application root.",
        inputSchema: z.object({
          domain: domainSchema,
          path: datastorePathSchema.default("data/lancedb"),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, path }) =>
        runTool(
          actor,
          "panelavo_inspect_lancedb",
          { type: "site", id: domain },
          { path },
          async () => {
            const { client } = await writableSiteForActor(actor, domain);
            return client.manageSiteDatastore(actor.cloudPanel, domain, {
              action: "inspect",
              driver: "lancedb",
              path,
            });
          },
        ),
    );

    server.registerTool(
      "panelavo_create_lancedb_snapshot",
      {
        title: "Create a selective LanceDB snapshot",
        description:
          "Briefly stop the website's allow-listed rootless Compose project, snapshot only LanceDB tables selected by include/exclude rules, restart the same project, and return a background job ID.",
        inputSchema: z.object({
          domain: domainSchema,
          path: datastorePathSchema.default("data/lancedb"),
          ...datastoreSelectionSchema,
          readyPath: healthPathSchema.default("/"),
          timeoutSeconds: z.number().int().min(30).max(1_800).default(1_800),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (
        { domain, path, include, exclude, readyPath, timeoutSeconds },
        context,
      ) => {
        const argumentsValue = {
          domain,
          path,
          include,
          exclude,
          readyPath,
          timeoutSeconds,
        };
        await writableSiteForActor(actor, domain);
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_create_lancedb_snapshot",
            arguments: argumentsValue,
            message: `Create a consistent selective LanceDB snapshot for ${domain}? Panelavo will briefly stop and restart only this site's rootless Compose project.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_create_lancedb_snapshot",
          { type: "site", id: domain },
          { path, include, exclude },
          async () => {
            const { client } = await writableSiteForActor(actor, domain);
            return startMcpJob(
              actor,
              {
                domain,
                kind: "selective LanceDB snapshot",
                timeoutSeconds,
                cancellable: false,
              },
              async ({ operationId, log }) => {
                await log(
                  "Quiescing the rootless Compose project and creating the selected table snapshot.",
                );
                const value = await client.manageSiteDatastore(
                  actor.cloudPanel,
                  domain,
                  {
                    action: "create-snapshot",
                    driver: "lancedb",
                    path,
                    include,
                    exclude,
                    readyPath,
                  },
                  { operationId },
                );
                await log(
                  "The selected tables were checksummed and the website restarted.",
                );
                return value;
              },
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_restore_lancedb_snapshot",
      {
        title: "Restore a selective LanceDB snapshot",
        description:
          "Validate and atomically swap selected LanceDB table directories from a Panelavo snapshot while the rootless Compose project is stopped. Restart, readiness, and numeric JSON checks gate success; failure restores the prior tables automatically.",
        inputSchema: z.object({
          domain: domainSchema,
          path: datastorePathSchema.default("data/lancedb"),
          snapshotId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
          ...datastoreSelectionSchema,
          readyPath: healthPathSchema.default("/"),
          checks: z.array(datastoreCheckSchema).max(10).default([]),
          timeoutSeconds: z.number().int().min(30).max(1_800).default(1_800),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (
        {
          domain,
          path,
          snapshotId,
          include,
          exclude,
          readyPath,
          checks,
          timeoutSeconds,
        },
        context,
      ) => {
        const argumentsValue = {
          domain,
          path,
          snapshotId,
          include,
          exclude,
          readyPath,
          checks,
          timeoutSeconds,
        };
        await writableSiteForActor(actor, domain);
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_restore_lancedb_snapshot",
            arguments: argumentsValue,
            confirmationPhrase: snapshotId,
            message: `Restore selected LanceDB tables from ${snapshotId} for ${domain}? Panelavo will restart the site and automatically restore the current tables if readiness or data checks fail.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_restore_lancedb_snapshot",
          { type: "site", id: domain },
          { path, snapshotId, include, exclude, checks: checks.length },
          async () => {
            const { client } = await writableSiteForActor(actor, domain);
            return startMcpJob(
              actor,
              {
                domain,
                kind: `restore LanceDB snapshot ${snapshotId}`,
                timeoutSeconds,
                cancellable: false,
              },
              async ({ operationId, log }) => {
                await log(
                  "Validating the snapshot and staging the selected LanceDB tables.",
                );
                const value = await client.manageSiteDatastore(
                  actor.cloudPanel,
                  domain,
                  {
                    action: "restore-snapshot",
                    driver: "lancedb",
                    path,
                    snapshotId,
                    include,
                    exclude,
                    readyPath,
                    checks,
                  },
                  { operationId },
                );
                await log(
                  "The table swap passed readiness and data validation.",
                );
                return value;
              },
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_get_site_automation",
      {
        title: "Inspect website automation",
        description:
          "Show a writable website's after-pull deployment steps, local backup schedule, redacted off-site destination, and remote backup inventory.",
        inputSchema: z.object({ domain: domainSchema }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ domain }) =>
        runTool(
          actor,
          "panelavo_get_site_automation",
          { type: "site", id: domain },
          {},
          async () => {
            const [deployHooks, backups] = await Promise.all([
              getSiteDeployHooksForActor(actor, domain),
              getSiteBackupAutomationForActor(actor, domain),
            ]);
            return { deployHooks, backups };
          },
        ),
    );

    server.registerTool(
      "panelavo_configure_site_uptime",
      {
        title: "Configure website uptime checks",
        description:
          "Enable or disable Panelavo's HTTPS health check for a writable website and choose a 1-60 minute interval.",
        inputSchema: z
          .object({ domain: domainSchema })
          .extend(uptimeToolSchema.shape),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ domain, enabled, intervalMinutes }, context) => {
        const argumentsValue = { domain, enabled, intervalMinutes };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_configure_site_uptime",
            arguments: argumentsValue,
            message: `Allow the AI assistant to ${enabled ? "enable" : "disable"} uptime checks for ${domain} with a ${intervalMinutes}-minute interval?`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_configure_site_uptime",
          { type: "site", id: domain },
          { enabled, intervalMinutes },
          () =>
            saveSiteUptimeForActor(actor, domain, {
              enabled,
              intervalMinutes,
            }),
        );
      },
    );

    server.registerTool(
      "panelavo_configure_deploy_hooks",
      {
        title: "Configure after-pull deployment steps",
        description:
          "Replace the ordered, allow-listed Operations that Panelavo runs after a successful Git pull. Send an empty list to remove the plan.",
        inputSchema: z.object({
          domain: domainSchema,
          hooks: z.array(deployHookToolSchema).max(10),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, hooks }, context) => {
        const argumentsValue = { domain, hooks };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_configure_deploy_hooks",
            arguments: argumentsValue,
            message: `Allow the AI assistant to replace the after-pull deployment plan for ${domain} with ${hooks.length} step${hooks.length === 1 ? "" : "s"}?`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_configure_deploy_hooks",
          { type: "site", id: domain },
          { hookCount: hooks.length },
          () => saveSiteDeployHooksForActor(actor, domain, hooks),
        );
      },
    );

    server.registerTool(
      "panelavo_configure_backup_schedule",
      {
        title: "Configure scheduled backups",
        description:
          "Configure daily or weekly UTC backups and local snapshot retention for a writable website.",
        inputSchema: z.object({
          domain: domainSchema,
          schedule: backupScheduleToolSchema,
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, schedule }, context) => {
        const argumentsValue = { domain, schedule };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_configure_backup_schedule",
            arguments: argumentsValue,
            message: `Allow the AI assistant to ${schedule.enabled ? "enable" : "disable"} the ${schedule.frequency} backup schedule for ${domain}? Retention is ${schedule.retention} local snapshots.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_configure_backup_schedule",
          { type: "site", id: domain },
          {
            enabled: schedule.enabled,
            frequency: schedule.frequency,
            retention: schedule.retention,
          },
          () => saveSiteBackupScheduleForActor(actor, domain, schedule),
        );
      },
    );

    server.registerTool(
      "panelavo_configure_offsite_backup",
      {
        title: "Configure off-site backups",
        description:
          "Save, test, or remove a website's encrypted S3-compatible backup destination. Existing credentials can be retained by leaving the secret empty.",
        inputSchema: z.object({
          domain: domainSchema,
          operation: z.discriminatedUnion("action", [
            z.object({
              action: z.literal("save"),
              destination: offsiteDestinationToolSchema,
            }),
            z.object({ action: z.literal("remove") }),
          ]),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ domain, operation }, context) => {
        const argumentsValue = { domain, operation };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_configure_offsite_backup",
            arguments: argumentsValue,
            message:
              operation.action === "remove"
                ? `Remove the encrypted off-site backup connection for ${domain}? Existing remote backup objects are not deleted.`
                : `Save and test the ${operation.destination.bucket} off-site backup destination for ${domain}? Review the endpoint and credential fields before approving.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_configure_offsite_backup",
          { type: "site", id: domain },
          { action: operation.action },
          async (): Promise<unknown> => {
            if (operation.action === "remove")
              return removeSiteOffsiteDestinationForActor(actor, domain);
            return saveSiteOffsiteDestinationForActor(
              actor,
              domain,
              operation.destination,
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_manage_offsite_backup",
      {
        title: "Manage an off-site backup",
        description:
          "Upload a complete local snapshot, restore a remote snapshot through Panelavo's validated local restore path, or delete one remote copy.",
        inputSchema: z.object({
          domain: domainSchema,
          action: z.enum(["upload", "restore", "delete"]),
          backupId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain, action, backupId }, context) => {
        const argumentsValue = { domain, action, backupId };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_manage_offsite_backup",
            arguments: argumentsValue,
            message:
              action === "restore"
                ? `Restore off-site backup ${backupId} over the live files and databases for ${domain}? This is an in-place overlay, not a clean replacement.`
                : action === "delete"
                  ? `Delete off-site backup ${backupId} for ${domain}? Type the backup ID to continue.`
                  : `Upload local snapshot ${backupId} to the off-site destination for ${domain}?`,
            ...(action === "delete" ? { confirmationPhrase: backupId } : {}),
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_manage_offsite_backup",
          { type: "site", id: domain },
          { action, backupId },
          () =>
            manageSiteOffsiteBackupForActor(actor, domain, action, backupId),
        );
      },
    );

    server.registerTool(
      "panelavo_manage_site_domains",
      {
        title: "Manage website domains and SSL",
        description:
          "Add or remove a visible domain, set the system-domain block or redirect policy, issue a selected-domain certificate, or ensure SSL for every configured domain. Panelavo keeps vhost, domain metadata, DNS planning, and certificates in sync.",
        inputSchema: z.object({
          domain: domainSchema.describe("The website's system domain."),
          operation: siteDomainOperationToolSchema,
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain, operation }, context) => {
        const argumentsValue = { domain, operation };
        const target = "domain" in operation ? operation.domain : domain;
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_manage_site_domains",
            arguments: argumentsValue,
            message: `Allow the AI assistant to ${operation.action} for ${domain}? This can change the live vhost, public DNS, or certificate configuration. Review the requested tool arguments before approving.`,
            ...(operation.action === "remove-alias"
              ? { confirmationPhrase: target }
              : {}),
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_manage_site_domains",
          { type: "site", id: domain },
          { action: operation.action, target },
          async () =>
            manageSiteDomainsForActor(
              actor,
              domain,
              operation,
              await getServerPublicIp(),
            ),
        );
      },
    );

    server.registerTool(
      "panelavo_point_site_dns",
      {
        title: "Point website DNS",
        description:
          "Create the Cloudflare DNS records needed to point one accessible system domain or visible alias at this Panelavo server. Existing conflicting records are preserved unless replace is explicitly approved.",
        inputSchema: z.object({
          domain: domainSchema,
          credentialId: z.string().min(1).max(128),
          zoneId: z.string().min(1).max(128),
          replace: z.boolean().default(false),
          proxied: z.boolean().default(false),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ domain, credentialId, zoneId, replace, proxied }, context) => {
        const access = await accessibleDomainTargetForActor(actor, domain, {
          write: true,
        });
        const argumentsValue = {
          domain,
          credentialId,
          zoneId,
          replace,
          proxied,
        };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain: access.site.domain,
            tool: "panelavo_point_site_dns",
            arguments: argumentsValue,
            message: replace
              ? `Allow the AI assistant to replace conflicting DNS records for ${domain} and point it to this server? Type the exact domain to continue.`
              : `Allow the AI assistant to create DNS records for ${domain} and point it to this server? Review the requested tool arguments before approving.`,
            ...(replace ? { confirmationPhrase: domain } : {}),
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_point_site_dns",
          { type: "domain", id: domain },
          { replace, proxied },
          async () =>
            pointSiteDnsForActor(
              actor,
              domain,
              { credentialId, zoneId, replace, proxied },
              await getServerPublicIp(),
            ),
        );
      },
    );

    server.registerTool(
      "panelavo_create_linked_service",
      {
        title: "Create a project endpoint (legacy name)",
        description:
          "Compatibility alias that creates a project endpoint. Healthy owned loopback ports activate; stopped ports may remain private pending reservations.",
        inputSchema: linkedServiceToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (
        { domain, serviceName, targetPort, aliases, allowPending },
        context,
      ) => {
        const argumentsValue = {
          domain,
          serviceName,
          targetPort,
          aliases,
          allowPending,
        };
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_create_linked_service",
            arguments: argumentsValue,
            message: `Allow the AI assistant to create the project endpoint ${serviceName} under ${domain} on port ${targetPort}? Review the domains and port before approving.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_create_linked_service",
          { type: "site", id: domain },
          { serviceName, targetPort, aliasCount: aliases.length },
          async () => {
            rateLimit(`mcp:site-create:${actor.user.id}`, 5, 10 * 60_000);
            const created = await createLinkedServiceForActor(
              actor,
              domain,
              { serviceName, targetPort, aliases, allowPending },
              { serverIp: await getServerPublicIp() },
            );
            return {
              site: created.site,
              endpoint: created.endpoint,
              warnings: created.warnings,
              verification: created.verification,
            };
          },
        );
      },
    );

    server.registerTool(
      "panelavo_create_project_endpoint",
      {
        title: "Create a project endpoint",
        description:
          "Create an HTTPS reverse-proxy endpoint for a port owned by the selected project. Healthy project-owned loopback ports activate immediately; stopped ports may be reserved as non-public pending endpoints.",
        inputSchema: linkedServiceToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (input, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain: input.domain,
            tool: "panelavo_create_project_endpoint",
            arguments: input,
            message: `Allow the AI assistant to create the ${input.serviceName} endpoint for ${input.domain} on project port ${input.targetPort}?`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_create_project_endpoint",
          { type: "site", id: input.domain },
          {
            serviceName: input.serviceName,
            targetPort: input.targetPort,
            aliasCount: input.aliases.length,
          },
          async () => {
            rateLimit(`mcp:site-create:${actor.user.id}`, 5, 10 * 60_000);
            const created = await createLinkedServiceForActor(
              actor,
              input.domain,
              input,
              { serverIp: await getServerPublicIp() },
            );
            return {
              endpoint: created.endpoint,
              warnings: created.warnings,
              verification: created.verification,
            };
          },
        );
      },
    );

    server.registerTool(
      "panelavo_update_project_endpoint",
      {
        title: "Change a project endpoint port",
        description:
          "Change a pending reservation or health-gate an active endpoint onto another project-owned loopback port. Active proxy changes automatically restore the previous target on failure.",
        inputSchema: updateProjectEndpointToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain: input.domain,
            tool: "panelavo_update_project_endpoint",
            arguments: input,
            message: `Allow the AI assistant to move endpoint ${input.endpointDomain} to project port ${input.targetPort}? The old proxy will be restored if the health gate fails.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_update_project_endpoint",
          { type: "site", id: input.domain },
          {
            endpointDomain: input.endpointDomain,
            targetPort: input.targetPort,
          },
          () =>
            updateProjectEndpointForActor(
              actor,
              input.domain,
              input.endpointDomain,
              { targetPort: input.targetPort },
            ),
        );
      },
    );

    server.registerTool(
      "panelavo_verify_project_endpoint",
      {
        title: "Verify a project endpoint",
        description:
          "Recheck endpoint ownership and HTTP health. A healthy pending reservation is activated as a real reverse-proxy website with domains and SSL; an unhealthy endpoint remains non-public.",
        inputSchema: projectEndpointSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (input, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain: input.domain,
            tool: "panelavo_verify_project_endpoint",
            arguments: input,
            message: `Allow Panelavo to verify ${input.endpointDomain} and activate it if its reserved project port is healthy?`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_verify_project_endpoint",
          { type: "site", id: input.domain },
          { endpointDomain: input.endpointDomain },
          async () =>
            verifyProjectEndpointForActor(
              actor,
              input.domain,
              input.endpointDomain,
              { serverIp: await getServerPublicIp() },
            ),
        );
      },
    );

    server.registerTool(
      "panelavo_delete_project_endpoint",
      {
        title: "Delete a project endpoint",
        description:
          "Delete a pending reservation or its linked reverse-proxy website. The parent project, application data, and other endpoints remain unchanged.",
        inputSchema: projectEndpointSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (input, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain: input.domain,
            tool: "panelavo_delete_project_endpoint",
            arguments: input,
            message: `Delete project endpoint ${input.endpointDomain}? Type the exact endpoint domain to continue.`,
            confirmationPhrase: input.endpointDomain,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_delete_project_endpoint",
          { type: "site", id: input.domain },
          { endpointDomain: input.endpointDomain },
          () =>
            deleteProjectEndpointForActor(
              actor,
              input.domain,
              input.endpointDomain,
            ),
        );
      },
    );

    server.registerTool(
      "panelavo_update_site",
      {
        title: "Update website settings",
        description:
          "Change the application root, serving directory, runtime, app port, reverse-proxy URL, or friendly label for an accessible website.",
        inputSchema: updateSiteToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ domain, ...settings }, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_update_site",
            arguments: { domain, ...settings },
            message: `Allow the AI assistant to change website settings for ${domain}? Review the requested tool arguments before approving.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_update_site",
          { type: "site", id: domain },
          {},
          () =>
            updateManagedSite(actor, domain, updateSiteSchema.parse(settings)),
        );
      },
    );

    server.registerTool(
      "panelavo_manage_site_section",
      {
        title: "Manage a website area",
        description:
          "Run an existing Panelavo website action with the same safety checks as the UI. Supported areas include operations, vhost, databases, certificates, security, access users, files, Git, environment, terminal, backups, cron jobs, and logs. Use the dedicated domain and DNS tools for domain, DNS, and SSL orchestration. Inspect the area first to discover current state and allowed actions.",
        inputSchema: siteSectionToolSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain, section, operation }, context) => {
        const action = String(operation.action ?? "");
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_manage_site_section",
            arguments: { domain, section, operation },
            message: `Allow the AI assistant to run the ${action || "requested"} action in ${section} for ${domain}? Review the requested tool arguments before approving.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_manage_site_section",
          { type: "site", id: domain },
          { section, action },
          () => manageSiteSectionForActor(actor, domain, section, operation),
        );
      },
    );

    server.registerTool(
      "panelavo_create_backup",
      {
        title: "Back up a website",
        description:
          "Create an on-server snapshot of the website files and selected databases before a change.",
        inputSchema: z.object({
          domain: domainSchema,
          files: z.boolean().default(true),
          databases: z.array(z.string().max(64)).max(50).optional(),
          note: z.string().max(200).optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ domain, ...backup }) =>
        runTool(
          actor,
          "panelavo_create_backup",
          { type: "site", id: domain },
          {},
          () =>
            manageSiteSectionForActor(actor, domain, "backups", {
              action: "create",
              ...backup,
            }),
        ),
    );

    server.registerTool(
      "panelavo_deploy_site",
      {
        title: "Deploy a website",
        description:
          "Run one of Panelavo's server-owned deployment plans after inspecting the operations preflight. Use the plan ID shown as ready.",
        inputSchema: z.object({
          domain: domainSchema,
          plan: z.enum(["compose", "node", "static-build", "php", "python"]),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain, plan }, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_deploy_site",
            arguments: { domain, plan },
            message: `Allow the AI assistant to deploy ${domain} with the ${plan} plan? This can restart the live website.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_deploy_site",
          { type: "site", id: domain },
          { plan },
          async () => {
            assertReadyOperation(
              await getSiteSectionForActor(actor, domain, "actions"),
              "plan",
              plan,
            );
            return manageSiteSectionForActor(actor, domain, "actions", {
              action: "deploy",
              plan,
            });
          },
        );
      },
    );

    server.registerTool(
      "panelavo_run_site_operation",
      {
        title: "Run a safe website operation",
        description:
          "Run an allow-listed Panelavo operation or repair. Inspect operations first and use only a command or fix currently marked ready. Host repairs remain Super Admin-only.",
        inputSchema: z.object({
          domain: domainSchema,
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
      async ({ domain, command, fix, script, name }, context) => {
        if (Boolean(command) === Boolean(fix))
          throw new AppError(
            "INVALID_REQUEST",
            "Choose exactly one operation command or repair.",
            400,
          );
        const selected = fix ?? command!;
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_run_site_operation",
            arguments: { domain, command, fix, script, name },
            message: `Allow the AI assistant to run ${selected} for ${domain}? This operation can change or restart the live website${fix ? " and may repair host software when your live role permits it" : ""}.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_run_site_operation",
          { type: "site", id: domain },
          { command, fix },
          async () => {
            assertReadyOperation(
              await getSiteSectionForActor(actor, domain, "actions"),
              fix ? "fix" : "command",
              selected,
            );
            return manageSiteSectionForActor(
              actor,
              domain,
              "actions",
              fix
                ? { action: "fix", fix }
                : { action: "run", command, script, name },
            );
          },
        );
      },
    );

    server.registerTool(
      "panelavo_execute_terminal_command",
      {
        title: "Run a website terminal command",
        description:
          "Run one bounded, non-interactive command as the unprivileged website system user inside its permitted working directory. This never runs as root.",
        inputSchema: z.object({
          domain: domainSchema,
          command: z.string().min(1).max(4000),
          cwd: z.string().max(512).optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain, command, cwd }, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_execute_terminal_command",
            arguments: { domain, command, cwd },
            message: `Allow the AI assistant to run a terminal command as the unprivileged website user for ${domain}? Review the exact command in the requested tool arguments before approving.`,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_execute_terminal_command",
          { type: "site", id: domain },
          {},
          () =>
            manageSiteSectionForActor(actor, domain, "terminal", {
              action: "exec",
              command,
              cwd,
            }),
        );
      },
    );

    server.registerTool(
      "panelavo_delete_site",
      {
        title: "Delete a website",
        description:
          "Permanently delete a website after checking project endpoints. Follow Panelavo's live action policy and ask in chat first when it marks the deletion Ask.",
        inputSchema: z.object({
          domain: domainSchema,
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ domain }, context) => {
        const confirmation = await requireSiteActionConfirmation(
          actor,
          confirmationManager,
          {
            context,
            domain,
            tool: "panelavo_delete_site",
            arguments: { action: "delete", domain },
            message: `Permanently delete ${domain}? This removes the website and cannot be undone by Panelavo. Type the exact domain to continue.`,
            confirmationPhrase: domain,
          },
        );
        if (confirmation) return confirmation;
        return runTool(
          actor,
          "panelavo_delete_site",
          { type: "site", id: domain },
          {},
          () => deleteManagedSite(actor, domain),
        );
      },
    );
  }

  if (["manager", "super-admin"].includes(actor.user.panelRole ?? "")) {
    server.registerTool(
      "panelavo_get_server_resources",
      {
        title: "Inspect server resources",
        description:
          "Get the server's current CPU, memory, disk, load, and per-user usage.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () =>
        runTool(
          actor,
          "panelavo_get_server_resources",
          { type: "server" },
          {},
          () => getCloudPanelClient().getServerResources(actor.cloudPanel),
        ),
    );
    server.registerTool(
      "panelavo_get_server_information",
      {
        title: "Inspect server information",
        description:
          "Get the server hostname, operating system, uptime, capacity, and installed software.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () =>
        runTool(
          actor,
          "panelavo_get_server_information",
          { type: "server" },
          {},
          () => getCloudPanelClient().getServerInfo(actor.cloudPanel),
        ),
    );
  }

  return server;
}
