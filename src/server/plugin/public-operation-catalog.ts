import type { Tool, ToolAnnotations } from "@modelcontextprotocol/server";
import { operationCommands, operationFixCommands } from "@/schemas/operations";

type JsonObject = Record<string, unknown>;

export type PublicOperation = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  annotations: ToolAnnotations;
  sourceNames: string[];
  dispatch: (values: JsonObject) => { name: string; arguments: JsonObject };
};

const replaced = new Set([
  // The gateway has its own copy, which needs no server.
  "panelavo_get_guide",
  "panelavo_start_site_job",
  "panelavo_run_site_recovery",
  "panelavo_configure_deploy_hooks",
  "panelavo_configure_offsite_backup",
  "panelavo_manage_offsite_backup",
  "panelavo_manage_site_domains",
  "panelavo_manage_site_section",
  "panelavo_run_site_operation",
]);

const sectionActions = {
  vhost: ["save"],
  databases: ["add", "delete", "import"],
  certificates: ["lets-encrypt", "set-default"],
  security: [
    "add-ip",
    "delete-ip",
    "add-bot",
    "delete-bot",
    "basic-auth",
    "cloudflare",
  ],
  users: ["generate-keypair", "add-ssh", "delete-ssh", "add-ftp", "delete-ftp"],
  "file-manager": [
    "paste",
    "new-file",
    "new-folder",
    "rename",
    "duplicate",
    "chmod",
    "compress",
    "extract",
    "delete",
  ],
  git: [
    "clone",
    "init",
    "set-remote",
    "fetch",
    "pull",
    "push",
    "checkout",
    "create-branch",
    "set-upstream",
    "merge",
    "resolve-conflict",
    "continue",
    "abort",
    "commit",
    "diff",
    "discard",
    "discard-all",
  ],
  env: ["save", "upsert"],
  backups: ["delete", "restore", "recover"],
  "cron-jobs": ["add", "edit", "pause", "resume", "run", "history", "delete"],
  logs: ["clear"],
} as const;

const sectionDuplicates = {
  actions: ["run", "deploy", "fix"],
  "file-manager": ["list", "read", "upload", "save-file"],
  terminal: ["exec"],
  backups: ["create"],
  logs: ["read"],
} as const;

const recoveryActions = [
  "repair-site-acl",
  "restart-rootless-runtime",
  "recover-rootless-migration",
] as const;
const destinationActions = ["save", "remove"] as const;
const offsiteActions = ["upload", "restore", "delete"] as const;
const domainActions = [
  "add-alias",
  "remove-alias",
  "set-www-canonical",
  "set-block",
  "issue-ssl",
  "ensure-ssl",
] as const;

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid public tool schema: ${label}.`);
  return value as JsonObject;
}

function properties(schema: JsonObject) {
  return object(schema.properties, "properties");
}

function branches(schema: JsonObject) {
  const variants = schema.anyOf ?? schema.oneOf;
  return Array.isArray(variants)
    ? variants.map((entry) => object(entry, "union branch"))
    : [schema];
}

function literal(schema: JsonObject, field: string) {
  return object(properties(schema)[field], field).const;
}

function selectorValues(schema: JsonObject, field: string) {
  const values = new Set<string>();
  for (const branch of branches(schema)) {
    const selector = object(properties(branch)[field], field);
    if (typeof selector.const === "string") values.add(selector.const);
    if (Array.isArray(selector.enum))
      selector.enum.forEach((value) => {
        if (typeof value === "string") values.add(value);
      });
  }
  return [...values].sort();
}

function assertSelectors(
  schema: JsonObject,
  field: string,
  expected: readonly string[],
  labelValue: string,
) {
  const actual = selectorValues(schema, field);
  const wanted = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted))
    throw new Error(
      `Public tool mapping for ${labelValue} is incomplete. Expected ${wanted.join(", ")}; found ${actual.join(", ")}.`,
    );
}

function select(schema: JsonObject, field: string, value: string) {
  const branch = branches(schema).find(
    (candidate) => literal(candidate, field) === value,
  );
  if (!branch)
    throw new Error(`Missing public schema branch ${field}=${value}.`);
  return structuredClone(branch);
}

function without(schema: JsonObject, fields: string[]) {
  const copy = structuredClone(schema);
  const nextProperties = properties(copy);
  fields.forEach((field) => delete nextProperties[field]);
  if (Array.isArray(copy.required))
    copy.required = copy.required.filter(
      (field) => typeof field === "string" && !fields.includes(field),
    );
  return copy;
}

function addProperties(
  schema: JsonObject,
  additions: JsonObject,
  required: string[] = [],
) {
  const copy = structuredClone(schema);
  copy.properties = { ...properties(copy), ...additions };
  const current = Array.isArray(copy.required)
    ? copy.required.filter(
        (field): field is string => typeof field === "string",
      )
    : [];
  copy.required = [...new Set([...current, ...required])];
  return copy;
}

function annotations(tool: Tool): ToolAnnotations {
  const value = tool.annotations;
  if (
    typeof value?.readOnlyHint !== "boolean" ||
    typeof value.destructiveHint !== "boolean" ||
    typeof value.idempotentHint !== "boolean" ||
    typeof value.openWorldHint !== "boolean"
  )
    throw new Error(`Panelavo tool ${tool.name} has incomplete annotations.`);
  return value;
}

function mergedAnnotations(tools: Tool[]): ToolAnnotations {
  return {
    readOnlyHint: tools.every(
      (tool) => annotations(tool).readOnlyHint === true,
    ),
    destructiveHint: tools.some(
      (tool) => annotations(tool).destructiveHint === true,
    ),
    idempotentHint: tools.every(
      (tool) => annotations(tool).idempotentHint === true,
    ),
    openWorldHint: tools.some(
      (tool) => annotations(tool).openWorldHint === true,
    ),
  };
}

function label(value: string) {
  return value
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function requiredTool(catalog: Map<string, Tool>, name: string) {
  const tool = catalog.get(name);
  if (!tool) throw new Error(`Missing canonical Panelavo tool ${name}.`);
  annotations(tool);
  return tool;
}

function direct(tool: Tool): PublicOperation {
  return {
    name: tool.name,
    title: tool.title ?? tool.name,
    description: tool.description ?? `Run ${tool.name}.`,
    inputSchema: tool.inputSchema as JsonObject,
    ...(tool.outputSchema
      ? { outputSchema: tool.outputSchema as JsonObject }
      : {}),
    annotations: annotations(tool),
    sourceNames: [tool.name],
    dispatch: (values) => ({ name: tool.name, arguments: values }),
  };
}

function fixedTopAction(
  tool: Tool,
  action: string,
  name: string,
  title: string,
  description: string,
): PublicOperation {
  return {
    name,
    title,
    description,
    inputSchema: without(tool.inputSchema as JsonObject, ["action"]),
    annotations: annotations(tool),
    sourceNames: [tool.name],
    dispatch: (values) => ({
      name: tool.name,
      arguments: { ...values, action },
    }),
  };
}

function fixedNestedAction(
  tool: Tool,
  action: string,
  name: string,
  title: string,
  description: string,
  field = "operation",
): PublicOperation {
  const source = tool.inputSchema as JsonObject;
  const operation = select(
    object(properties(source)[field], field),
    "action",
    action,
  );
  const fixedOperation = without(operation, ["action"]);
  const operationHasInput = Object.keys(properties(fixedOperation)).length > 0;
  const inputSchema = operationHasInput
    ? addProperties(without(source, [field]), { [field]: fixedOperation }, [
        field,
      ])
    : without(source, [field]);
  return {
    name,
    title,
    description,
    inputSchema,
    annotations: annotations(tool),
    sourceNames: [tool.name],
    dispatch: (values) => {
      const { [field]: operationValue, ...rest } = values;
      return {
        name: tool.name,
        arguments: {
          ...rest,
          [field]: {
            ...(operationHasInput ? object(operationValue, field) : {}),
            action,
          },
        },
      };
    },
  };
}

function operationTools(run: Tool, start: Tool): PublicOperation[] {
  const runSchema = run.inputSchema as JsonObject;
  const runProperties = properties(runSchema);
  const startProperties = properties(start.inputSchema as JsonObject);
  const modeProperties = {
    background: {
      type: "boolean",
      default: false,
      description: "Queue this same operation as a background job.",
    },
    timeoutSeconds: startProperties.timeoutSeconds,
  };
  const make = (kind: "command" | "fix", value: string) => {
    const needsScript = ["node-run", "npm-run"].includes(value);
    const needsName = [
      "pm2-restart-one",
      "pm2-stop-one",
      "pm2-delete-one",
      "prepare-rootless-migration",
    ].includes(value);
    let schema = without(runSchema, ["command", "fix", "script", "name"]);
    schema = addProperties(schema, {
      ...(needsScript ? { script: runProperties.script } : {}),
      ...(needsName ? { name: runProperties.name } : {}),
      ...modeProperties,
    });
    const prefix = kind === "command" ? "run" : "repair";
    return {
      name: `panelavo_${prefix}_${value.replaceAll("-", "_")}`,
      title: `${kind === "command" ? "Run" : "Repair"} ${label(value)}`,
      description: `${kind === "command" ? "Run" : "Apply"} the fixed ${value} website ${kind === "command" ? "operation" : "repair"}. Set background only when this same operation should continue as a tracked job.`,
      inputSchema: schema,
      annotations: mergedAnnotations([run, start]),
      sourceNames: [run.name, start.name],
      dispatch: (values: JsonObject) => {
        const { background, timeoutSeconds, domain, ...parameters } = values;
        const operation = {
          ...parameters,
          kind: "operation",
          [kind]: value,
        };
        return background === true
          ? {
              name: start.name,
              arguments: { domain, timeoutSeconds, job: operation },
            }
          : {
              name: run.name,
              arguments: { domain, ...parameters, [kind]: value },
            };
      },
    } satisfies PublicOperation;
  };
  return [
    ...operationCommands.map((command) => make("command", command)),
    ...operationFixCommands.map((fix) => make("fix", fix)),
  ];
}

function backgroundJob(start: Tool, kind: "deploy" | "backup") {
  const source = start.inputSchema as JsonObject;
  const job = select(object(properties(source).job, "job"), "kind", kind);
  const inputSchema = addProperties(
    without(source, ["job"]),
    properties(without(job, ["kind"])),
    (without(job, ["kind"]).required as string[] | undefined) ?? [],
  );
  return {
    name: `panelavo_start_${kind}_job`,
    title: `Start Background ${label(kind)} Job`,
    description: `Queue one ${kind} as a tracked background job. This tool cannot select another operation kind.`,
    inputSchema,
    annotations: annotations(start),
    sourceNames: [start.name],
    dispatch: (values) => {
      const jobFields = Object.keys(properties(without(job, ["kind"])));
      const jobValue: JsonObject = { kind };
      const argumentsValue = { ...values };
      for (const field of jobFields) {
        if (field in argumentsValue) {
          jobValue[field] = argumentsValue[field];
          delete argumentsValue[field];
        }
      }
      return {
        name: start.name,
        arguments: { ...argumentsValue, job: jobValue },
      };
    },
  } satisfies PublicOperation;
}

// Fixed section actions that only read, though the section tool can write.
const readOnlySectionActions = new Set(["cron-jobs:history"]);

function sectionTools(tool: Tool): PublicOperation[] {
  const source = tool.inputSchema as JsonObject;
  return Object.entries(sectionActions).flatMap(([section, actions]) => {
    const sectionSchema = select(source, "section", section);
    const operationSchema = object(
      properties(sectionSchema).operation,
      `${section}.operation`,
    );
    return actions.map((action) => {
      const operation = select(operationSchema, "action", action);
      const fixedOperation = without(operation, ["action"]);
      const hasInput = Object.keys(properties(fixedOperation)).length > 0;
      return {
        name: `panelavo_${section.replaceAll("-", "_")}_${action.replaceAll("-", "_")}`,
        title: `${label(action)} ${label(section)}`,
        description: `Run only the fixed ${action} action in the ${section} website area. Inspect that area first and use its current IDs, paths, and names.`,
        inputSchema: hasInput
          ? addProperties(
              without(sectionSchema, ["section", "operation"]),
              { operation: fixedOperation },
              ["operation"],
            )
          : without(sectionSchema, ["section", "operation"]),
        annotations: readOnlySectionActions.has(`${section}:${action}`)
          ? {
              ...annotations(tool),
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
            }
          : annotations(tool),
        sourceNames: [tool.name],
        dispatch: (values) => {
          const { operation: operationValue, ...rest } = values;
          return {
            name: tool.name,
            arguments: {
              ...rest,
              section,
              operation: {
                ...(hasInput ? object(operationValue, "operation") : {}),
                action,
              },
            },
          };
        },
      } satisfies PublicOperation;
    });
  });
}

const publicDescriptions: Record<string, string> = {
  panelavo_run_node_install:
    "Install this website's declared Node.js dependencies using the package manager and lockfile detected by Operations. Runs as the site user in its application root and can replace node_modules. Use only when Operations marks dependency installation ready.",
  panelavo_run_node_run:
    "Run one existing package.json script selected from this website's Operations results, using its detected package manager. Runs as the site user in the application root. The script must be ready in Operations; a build script may replace generated application files.",
  panelavo_run_python_install:
    "Synchronize this website's detected Python dependency definition into its isolated application environment using the manager selected by Operations. This changes installed application packages; resolve its dependency and virtual-environment blockers first.",
  panelavo_run_prepare_rootless_migration:
    "Prepare the single Compose service named by name for migration from rootful Docker to the site user's private rootless daemon. Pull or cold-build its image while the existing rootful website stays online. Requires a ready preparation action and Super Admin authorization.",
  panelavo_run_cutover_rootless_migration:
    "Switch this website's fully prepared Compose project from rootful to rootless Docker. Briefly stop the retained rootful containers, journal and translate bind-mount ownership, start the prepared private project, verify health, and restore the rootful project on failure. Super Admin only.",
  panelavo_run_recover_rootless_migration:
    "Recover this website after an interrupted rootless migration by restoring its saved numeric-ownership journal and restarting the retained rootful containers. Changes website availability and requires Super Admin authorization. The journal is retained until recovery is verified.",
  panelavo_recover_recover_rootless_migration:
    "Restore this website's saved ownership journal and restart its retained rootful containers after an interrupted rootless migration. This controlled recovery affects website availability, requires Super Admin authorization, and retains the journal until recovery succeeds.",
  panelavo_backups_recover:
    "Recover the website's pre-restore state from the retained recovery snapshot identified by id. This destructive recovery replaces files and imports the saved databases, stays bound to the selected website, and requires the originating Panelavo server's confirmation.",
  panelavo_repair_align_application_port:
    "Align the verified .env PORT value or Compose host-port mapping shown in Operations with this website's authoritative CloudPanel application port. Keep a timestamped backup and loopback-only published ports. Does not restart the website; ambiguous settings must be resolved first.",
  panelavo_security_add_ip:
    "Add the supplied IP value to this website's blocked-IP list and apply its Nginx access rules. Requests from that value are blocked for this website. Inspect its current security settings before adding an entry.",
  panelavo_security_delete_ip:
    "Remove one existing value from this website's blocked-IP list and apply its Nginx access rules. Use the exact value returned by security inspection; removing the entry restores access for that value.",
  panelavo_security_add_bot:
    "Add the supplied bot name to this website's blocked-bot list and apply its Nginx rules. Use this to block that bot from the selected website after inspecting the current security settings.",
  panelavo_security_delete_bot:
    "Remove the supplied existing bot name from this website's blocked-bot list and apply its Nginx rules. Use the exact name returned by security inspection; the bot is no longer blocked by that entry.",
  panelavo_security_cloudflare:
    "Toggle CloudPanel's Allow traffic from Cloudflare only setting for this website and apply its Nginx rules. Enabling it blocks direct requests that do not arrive through Cloudflare; disabling it permits normal direct traffic again.",
  panelavo_update_project_endpoint:
    "Change one project endpoint to a parent-owned 127.0.0.1 port on the selected connected Panelavo server. This gateway writes to that independently operated server. Active proxy changes verify HTTP health and restore the previous upstream on failure; pending reservations remain private.",
};

export function publicOperationCatalog(tools: Tool[]) {
  const catalog = new Map(tools.map((tool) => [tool.name, tool]));
  const operations: PublicOperation[] = tools
    .filter((tool) => !replaced.has(tool.name))
    .map(direct);

  const run = requiredTool(catalog, "panelavo_run_site_operation");
  const start = requiredTool(catalog, "panelavo_start_site_job");
  const runProperties = properties(run.inputSchema as JsonObject);
  const commandValues = object(runProperties.command, "command").enum;
  const fixValues = object(runProperties.fix, "fix").enum;
  if (
    JSON.stringify(commandValues) !== JSON.stringify(operationCommands) ||
    JSON.stringify(fixValues) !== JSON.stringify(operationFixCommands)
  )
    throw new Error("Public website operation mappings are incomplete.");
  assertSelectors(
    object(properties(start.inputSchema as JsonObject).job, "job"),
    "kind",
    ["deploy", "backup", "operation"],
    "background job kinds",
  );
  operations.push(
    ...operationTools(run, start),
    backgroundJob(start, "deploy"),
    backgroundJob(start, "backup"),
  );

  const recovery = requiredTool(catalog, "panelavo_run_site_recovery");
  const recoverySelector = object(
    properties(recovery.inputSchema as JsonObject).action,
    "recovery action",
  ).enum;
  if (JSON.stringify(recoverySelector) !== JSON.stringify(recoveryActions))
    throw new Error("Public recovery mappings are incomplete.");
  for (const action of recoveryActions)
    operations.push(
      fixedTopAction(
        recovery,
        action,
        `panelavo_recover_${action.replaceAll("-", "_")}`,
        `Recover ${label(action)}`,
        `Run only the fixed ${action} controlled website recovery.`,
      ),
    );

  const hooks = requiredTool(catalog, "panelavo_configure_deploy_hooks");
  operations.push({
    ...direct(hooks),
    name: "panelavo_save_deploy_hook_plan",
    title: "Save After-pull Deployment Plan",
    description:
      "Save the ordered after-pull plan as configuration only. This does not run any command now; stored steps run only after a later authorized successful Git pull.",
  });

  const destination = requiredTool(
    catalog,
    "panelavo_configure_offsite_backup",
  );
  assertSelectors(
    object(
      properties(destination.inputSchema as JsonObject).operation,
      "destination operation",
    ),
    "action",
    destinationActions,
    "off-site destination actions",
  );
  operations.push(
    fixedNestedAction(
      destination,
      "save",
      "panelavo_save_offsite_backup_destination",
      "Save Off-site Backup Destination",
      "Save and test one encrypted S3-compatible backup destination.",
    ),
    fixedNestedAction(
      destination,
      "remove",
      "panelavo_remove_offsite_backup_destination",
      "Remove Off-site Backup Destination",
      "Remove the saved off-site destination without deleting remote objects.",
    ),
  );

  const offsite = requiredTool(catalog, "panelavo_manage_offsite_backup");
  const offsiteSelector = object(
    properties(offsite.inputSchema as JsonObject).action,
    "off-site action",
  ).enum;
  if (JSON.stringify(offsiteSelector) !== JSON.stringify(offsiteActions))
    throw new Error("Public off-site backup mappings are incomplete.");
  for (const action of offsiteActions)
    operations.push(
      fixedTopAction(
        offsite,
        action,
        `panelavo_${action}_offsite_backup`,
        `${label(action)} Off-site Backup`,
        `${label(action)} one identified off-site backup.`,
      ),
    );

  const domains = requiredTool(catalog, "panelavo_manage_site_domains");
  assertSelectors(
    object(
      properties(domains.inputSchema as JsonObject).operation,
      "domain operation",
    ),
    "action",
    domainActions,
    "domain actions",
  );
  for (const action of domainActions)
    operations.push(
      fixedNestedAction(
        domains,
        action,
        `panelavo_domains_${action.replaceAll("-", "_")}`,
        `${label(action)} Website Domain`,
        `Run only the fixed ${action} domain and certificate action.`,
      ),
    );

  const sections = requiredTool(catalog, "panelavo_manage_site_section");
  const sectionSchema = sections.inputSchema as JsonObject;
  const expectedSections = new Set([
    ...Object.keys(sectionActions),
    ...Object.keys(sectionDuplicates),
  ]);
  assertSelectors(
    sectionSchema,
    "section",
    [...expectedSections],
    "website sections",
  );
  for (const section of expectedSections) {
    const branch = select(sectionSchema, "section", section);
    assertSelectors(
      object(properties(branch).operation, `${section}.operation`),
      "action",
      [
        ...((sectionActions as Record<string, readonly string[]>)[section] ??
          []),
        ...((sectionDuplicates as Record<string, readonly string[]>)[section] ??
          []),
      ],
      `${section} actions`,
    );
  }
  operations.push(...sectionTools(sections));

  const names = new Set<string>();
  for (const operation of operations) {
    if (names.has(operation.name))
      throw new Error(`Duplicate public Panelavo tool ${operation.name}.`);
    names.add(operation.name);
  }
  return operations.map((operation) => ({
    ...operation,
    description: publicDescriptions[operation.name] ?? operation.description,
    annotations:
      operation.name === "panelavo_update_project_endpoint"
        ? { ...operation.annotations, openWorldHint: true }
        : operation.annotations,
  }));
}
