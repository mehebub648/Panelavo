import { createDecipheriv, createHash, randomUUID } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOOL = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const ACTION = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const APPROVAL_DIAGNOSTIC_AGE = 10 * 60_000;
const MODES = new Set(["allow", "block", "ask"]);
const ADMIN_TOOLS = new Set([
  "panelavo_list_users",
  "panelavo_manage_user",
  "panelavo_get_panel_settings",
  "panelavo_update_panel_settings",
  "panelavo_get_update_status",
  "panelavo_install_update",
  "panelavo_get_vpn",
  "panelavo_manage_vpn",
  "panelavo_read_audit_log",
  "panelavo_test_notifications",
  "panelavo_list_site_moves",
  "panelavo_manage_site_move",
]);
const REVIEWED_READ_TOOLS = new Set([
  "panelavo_list_site_moves",
  "panelavo_get_installation_identity",
  "panelavo_whoami",
  "panelavo_list_sites",
  "panelavo_get_site",
  "panelavo_get_site_section",
  "panelavo_get_site_domains",
  "panelavo_get_site_dns",
  "panelavo_list_linked_services",
  "panelavo_get_site_uptime",
  "panelavo_list_activity",
  "panelavo_get_site_creation_options",
  "panelavo_list_project_ports",
  "panelavo_list_files",
  "panelavo_read_file",
  "panelavo_read_site_log",
  "panelavo_get_artifact_upload",
  "panelavo_get_site_job",
  "panelavo_list_site_jobs",
  "panelavo_list_site_releases",
  "panelavo_diagnose_site_proxy",
  "panelavo_inspect_lancedb",
  "panelavo_get_site_automation",
  "panelavo_get_server_information",
  "panelavo_get_server_resources",
  "panelavo_list_users",
  "panelavo_get_panel_settings",
  "panelavo_get_update_status",
  "panelavo_get_vpn",
  "panelavo_read_audit_log",
  "panelavo_get_account_ssh_authorization",
]);
const SSH_TOOLS = new Set([
  "panelavo_ssh_command",
  "panelavo_request_account_ssh_authorization",
  "panelavo_get_account_ssh_authorization",
  "panelavo_revoke_account_ssh_authorization",
  "panelavo_prepare_account_ssh_command",
]);
const REVIEWED_WRITE_TOOLS = new Set([
  "panelavo_create_site", "panelavo_update_site", "panelavo_delete_site", "panelavo_manage_site_section", "panelavo_manage_site_domains", "panelavo_point_site_dns", "panelavo_create_linked_service",
  "panelavo_create_project_endpoint", "panelavo_update_project_endpoint", "panelavo_verify_project_endpoint", "panelavo_delete_project_endpoint",
  "panelavo_write_file", "panelavo_upload_file", "panelavo_execute_terminal_command", "panelavo_restart_site", "panelavo_begin_artifact_upload", "panelavo_upload_artifact_chunk", "panelavo_delete_artifact_upload", "panelavo_deploy_site", "panelavo_deploy_artifact_release", "panelavo_rollback_site_release", "panelavo_run_site_recovery", "panelavo_run_site_operation", "panelavo_start_site_job", "panelavo_cancel_site_job",
  "panelavo_configure_site_uptime", "panelavo_configure_deploy_hooks", "panelavo_configure_backup_schedule", "panelavo_configure_offsite_backup", "panelavo_manage_offsite_backup", "panelavo_create_backup", "panelavo_create_lancedb_snapshot", "panelavo_restore_lancedb_snapshot",
  "panelavo_manage_user", "panelavo_update_panel_settings", "panelavo_install_update", "panelavo_manage_vpn", "panelavo_test_notifications", "panelavo_manage_site_move",
]);
const REVIEWED_ACTIONS = new Map([
  ["panelavo_manage_user", new Set(["update", "delete"])],
  ["panelavo_manage_site_section", new Set(["security.basic-auth"])],
  ["panelavo_manage_site_domains", new Set(["add-alias", "remove-alias", "set-www-canonical", "set-block", "issue-ssl", "ensure-ssl"])],
  ["panelavo_configure_offsite_backup", new Set(["save", "remove"])],
  ["panelavo_manage_offsite_backup", new Set(["upload", "restore", "delete"])],
  ["panelavo_manage_vpn", new Set(["install", "start", "stop", "restart", "uninstall", "rename-device", "revoke-device"])],
  ["panelavo_start_site_job", new Set(["deploy", "backup", "operation"])],
  ["panelavo_manage_site_move", new Set(["check", "copy", "switch", "return", "cancel", "finish", "point-dns", "end-access"])],
]);

const SITE_SECTION_ACTIONS = Object.freeze({
  vhost: ["save"],
  databases: ["add", "delete"],
  certificates: ["lets-encrypt", "set-default"],
  security: ["add-ip", "delete-ip", "add-bot", "delete-bot", "basic-auth", "cloudflare"],
  users: ["generate-keypair", "add-ssh", "delete-ssh", "add-ftp", "delete-ftp"],
  "file-manager": ["paste", "new-file", "new-folder", "rename", "duplicate", "chmod", "compress", "extract", "delete", "list", "read", "upload", "save-file"],
  git: ["clone", "init", "set-remote", "fetch", "pull", "push", "checkout", "create-branch", "set-upstream", "merge", "resolve-conflict", "continue", "abort", "commit", "diff", "discard", "discard-all"],
  env: ["save", "upsert"],
  terminal: ["exec"],
  backups: ["delete", "restore", "recover", "create"],
  "cron-jobs": ["add", "delete"],
  logs: ["clear", "read"],
  actions: ["run", "deploy", "fix"],
});
const READABLE_SITE_SECTIONS = Object.freeze(["settings", "actions", "vhost", "databases", "certificates", "security", "users", "file-manager", "git", "env", "terminal", "backups", "cron-jobs", "logs"]);
const POLICY_ACTIONS = new Map([
  ...[...REVIEWED_ACTIONS].map(([tool, actions]) => [tool, [...actions]]),
  ["panelavo_get_site_section", [...READABLE_SITE_SECTIONS]],
  ["panelavo_manage_site_section", Object.entries(SITE_SECTION_ACTIONS).flatMap(([section, actions]) => actions.map((action) => `${section}.${action}`))],
  ["panelavo_update_panel_settings", ["connection.rename", "connection.disconnect"]],
]);

export function policyActionsForTool(tool) {
  return [...(POLICY_ACTIONS.get(String(tool)) ?? [])];
}

const failure = (code, message, status = 403, details = {}) => Object.assign(new Error(message), { code, status, ...details });

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

export function policyControlId({ serverId = null, tool, action = null }) {
  const scope = serverId === null ? "account" : String(serverId).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64) || "server";
  const digest = createHash("sha256").update(stable({ serverId, tool: String(tool ?? ""), action: action === null || action === "" ? null : String(action) })).digest("hex").slice(0, 16);
  return `policy-${scope}-${digest}`;
}

export function canonicalPolicyAction(tool, args) {
  const object = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  let value;
  if (tool === "panelavo_manage_site_section" && typeof object.section === "string" && typeof object.operation?.action === "string") value = `${object.section}.${object.operation.action}`;
  else if (tool === "panelavo_get_site_section") value = object.section;
  else if (tool === "panelavo_update_panel_settings" && typeof object.connection?.action === "string") value = `connection.${object.connection.action}`;
  else if (tool === "panelavo_start_site_job") value = object.job?.kind;
  else if (["panelavo_manage_site_domains", "panelavo_configure_offsite_backup"].includes(tool)) value = object.operation?.action;
  else value = object.action;
  return typeof value === "string" && ACTION.test(value) ? value : null;
}

export function isAdministrationTool(tool) {
  return ADMIN_TOOLS.has(String(tool));
}

export function isAccountSshTool(tool) {
  return SSH_TOOLS.has(String(tool));
}

export function policyCapability(tool) {
  if (isAccountSshTool(tool)) return "account-ssh";
  if (isAdministrationTool(tool)) return "administration";
  return "website";
}

function hasSensitiveArguments(tool, args) {
  if (tool === "panelavo_get_site_section") return ["env", "security", "users", "databases", "terminal", "vhost"].includes(String(args?.section ?? ""));
  if (tool === "panelavo_read_file") {
    const path = String(args?.path ?? "").replaceAll("\\", "/").toLowerCase();
    return /(^|\/)\.env(?:\.|$)/.test(path) || /(^|\/)(?:credentials?|secrets?|private[-_.]?key)(?:\.|$)/.test(path);
  }
  return false;
}

export function policyCategory({ tool, args = {}, sensitive, readOnly }) {
  if (isAccountSshTool(tool)) return "ssh";
  if (sensitive === true || hasSensitiveArguments(tool, args)) return "sensitive";
  if (tool === "panelavo_get_site_section" && typeof args?.section === "string" && args.section && !READABLE_SITE_SECTIONS.includes(args.section)) return "unknown";
  if (readOnly === true && REVIEWED_READ_TOOLS.has(tool)) return "read";
  if (readOnly === false && REVIEWED_WRITE_TOOLS.has(tool)) {
    const action = canonicalPolicyAction(tool, args);
    if (!action || REVIEWED_ACTIONS.get(tool)?.has(action)) return "write";
  }
  return "unknown";
}

function currentConnection(state, accountId, serverId) {
  return state.connections.find((item) => item.id === serverId && item.accountId === accountId && item.status === "active") ?? null;
}

function currentGrant(state, auth) {
  const account = state.accounts.find((item) => item.id === auth.accountId);
  const grant = state.pluginGrants.find((item) => item.id === auth.grantId && item.accountId === auth.accountId && item.clientId === auth.clientId && !item.revokedAt && item.expiresAt > Date.now()) ?? null;
  const credential = state.pluginAccessTokens.find((item) => item.id === auth.credentialId && item.grantId === auth.grantId && item.accountId === auth.accountId && item.clientId === auth.clientId && !item.revokedAt && item.expiresAt > Date.now()) ?? null;
  return account && grant && credential && account.sessionVersion === grant.sessionVersion && credential.sessionVersion === grant.sessionVersion ? grant : null;
}

function approvedSsh(state, accountId, serverId) {
  return state.accountSshAuthorizations.some((item) => item.accountId === accountId && (item.connectionId ?? item.serverId) === serverId && ["approved", "active"].includes(item.status));
}

function policyMatch(state, { accountId, serverId, tool, action, category }) {
  const candidates = state.appPolicies.filter((item) => item.accountId === accountId && MODES.has(item.mode));
  return policyMatchFromCandidates(candidates, { serverId, tool, action, category });
}

function policyMatchFromCandidates(candidates, { serverId, tool, action, category }) {
  const find = (wantedServer, wantedTool, wantedAction = null) => candidates.find((item) => (item.serverId ?? null) === wantedServer && item.tool === wantedTool && (item.action ?? null) === wantedAction);
  return find(serverId, tool, action) || find(serverId, tool) || find(null, tool, action) || find(null, tool) || (category !== "unknown" ? find(serverId, `$${category}`) || find(null, `$${category}`) : null) || null;
}

export function policyDefaultMode(category) {
  return category === "read" ? "allow" : "ask";
}

export function policyArgumentsForAction(tool, action) {
  if (!action) return {};
  if (tool === "panelavo_get_site_section") return { section: action };
  if (tool === "panelavo_manage_site_section") {
    const separator = action.indexOf(".");
    return separator > 0 ? { section: action.slice(0, separator), operation: { action: action.slice(separator + 1) } } : {};
  }
  if (["panelavo_manage_site_domains", "panelavo_configure_offsite_backup"].includes(tool)) return { operation: { action } };
  if (tool === "panelavo_update_panel_settings" && action.startsWith("connection.")) return { connection: { action: action.slice("connection.".length) } };
  if (tool === "panelavo_start_site_job") return { job: { kind: action } };
  return { action };
}

export function getPolicySetting({ policies = [], accountId, serverId = null, tool, action = null, skipExact = false }) {
  const normalizedTool = String(tool ?? "");
  const normalizedAction = action === null || action === "" ? null : String(action);
  const category = /^\$(read|write|sensitive|ssh)$/.test(normalizedTool)
    ? normalizedTool.slice(1)
    : policyCategory({
      tool: normalizedTool,
      args: policyArgumentsForAction(normalizedTool, normalizedAction),
      readOnly: REVIEWED_READ_TOOLS.has(normalizedTool) ? true : REVIEWED_WRITE_TOOLS.has(normalizedTool) ? false : undefined,
    });
  const candidates = Array.isArray(policies) ? policies.filter((item) => item?.accountId === accountId && MODES.has(item.mode)) : [];
  const isExact = (item) => (item.serverId ?? null) === serverId && item.tool === normalizedTool && (item.action ?? null) === normalizedAction;
  const exactPolicy = candidates.find(isExact) ?? null;
  const resolve = (items) => {
    const policy = policyMatchFromCandidates(items, { serverId, tool: normalizedTool, action: normalizedAction, category });
    return { mode: policy?.mode ?? policyDefaultMode(category), source: policy ? "policy" : "default", policy: policy ? structuredClone(policy) : null };
  };
  const setting = resolve(skipExact && exactPolicy ? candidates.filter((item) => item !== exactPolicy) : candidates);
  const exactOverride = !skipExact && Boolean(exactPolicy) && setting.policy?.id === exactPolicy.id;
  return {
    ...setting,
    category,
    exactOverride,
    inherited: !exactOverride,
    parent: exactOverride ? resolve(candidates.filter((item) => item !== exactPolicy)) : null,
  };
}

function approvalDigest(auth, serverId, tool, args) {
  return createHash("sha256").update(stable({ accountId: auth.accountId, clientId: auth.clientId, grantId: auth.grantId, credentialId: auth.credentialId, serverId, tool, args })).digest("hex");
}

function policyFingerprint(decision) {
  return createHash("sha256").update(stable({ mode: decision.mode, source: decision.source, capability: decision.capability, category: decision.category, action: decision.action, policyId: decision.policyId ?? null, policyUpdatedAt: decision.policyUpdatedAt ?? null, reason: decision.reason ?? null })).digest("hex");
}

function authorizationProof(auth, serverId, tool, args, decision) {
  return { accountId: auth.accountId, clientId: auth.clientId, grantId: auth.grantId, credentialId: auth.credentialId, serverId, tool, digest: approvalDigest(auth, serverId, tool, args), policyFingerprint: policyFingerprint(decision), capability: decision.capability };
}

function approvalKey(secret) {
  return createHash("sha256").update("panelavo-app-approval-v1\0").update(secret).digest();
}

function approvalBinding(item) {
  return stable({ purpose: "panelavo-app-approval-review-v1", id: item.id, accountId: item.accountId, clientId: item.clientId, grantId: item.grantId, credentialId: item.credentialId, serverId: item.serverId, tool: item.tool, digest: item.digest });
}

function openApprovalArgs(value, secret, item) {
  const [version, iv, tag, bytes, extra] = String(value).split(".");
  if (version !== "v1" || extra || !iv || !tag || !bytes) throw new Error("Invalid approval review data");
  const decipher = createDecipheriv("aes-256-gcm", approvalKey(secret), Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(approvalBinding(item))); decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bytes, "base64url")), decipher.final()]).toString("utf8"));
}

function reviewFields(tool, args) {
  const redact = value => Array.isArray(value) ? value.map(redact) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /password|secret|token|credential|private.?key|api.?key|^(?:content|entries|value)$/i.test(key) ? "[hidden]" : redact(item)])) : value;
  const exactArgs = stable(redact(args ?? {}));
  if (Buffer.byteLength(exactArgs, "utf8") > 8_000) throw failure("APPROVAL_UNREVIEWABLE", "These exact arguments are too large for a safe browser approval.", 413);
  return [{ label: tool === "panelavo_ssh_command" ? "Exact SSH arguments" : "Exact arguments", value: exactArgs }];
}

function prune(state, now) {
  state.appApprovals = state.appApprovals.filter((item) => item.expiresAt + APPROVAL_DIAGNOSTIC_AGE > now);
  for (const item of state.appApprovals) {
    if (item.expiresAt <= now || item.consumedAt || item.status === "denied") {
      delete item.encryptedArgs;
      delete item.opaqueHash;
    }
  }
  if (state.appPolicyEvents.length > 10_000) state.appPolicyEvents.splice(0, state.appPolicyEvents.length - 10_000);
}

function recordEvent(state, type, values) {
  state.appPolicyEvents.push({ id: randomUUID(), type, at: new Date().toISOString(), ...values });
}

export function createAccessPolicy({ store, origin, secret }) {
  if (!store || typeof store.snapshot !== "function" || typeof store.mutate !== "function") throw new Error("Access policy requires a RegistryStore");
  if (typeof origin !== "string" || !origin.startsWith("https://")) throw new Error("Access policy requires an HTTPS origin");

  function effective({ accountId, serverId, tool, args = {}, sensitive, readOnly }) {
    if (!UUID.test(accountId ?? "") || !UUID.test(serverId ?? "") || !TOOL.test(tool ?? "")) throw failure("INVALID_POLICY_REQUEST", "The access policy request is invalid.", 400);
    const state = store.snapshot();
    if (!currentConnection(state, accountId, serverId)) throw failure("SERVER_NOT_AVAILABLE", "This server is not actively connected to this account.", 404);
    const capability = policyCapability(tool);
    const category = policyCategory({ tool, args, sensitive, readOnly });
    if (capability === "account-ssh" && ["panelavo_ssh_command", "panelavo_prepare_account_ssh_command", "panelavo_revoke_account_ssh_authorization"].includes(tool) && !approvedSsh(state, accountId, serverId)) {
      return { mode: "block", source: "ssh-enrollment", capability, category, action: canonicalPolicyAction(tool, args), reason: "Account SSH is not approved for this server." };
    }
    const action = canonicalPolicyAction(tool, args);
    const policy = policyMatch(state, { accountId, serverId, tool, action, category });
    return { mode: policy?.mode ?? policyDefaultMode(category), source: policy ? "policy" : "default", capability, category, action, policyId: policy?.id ?? null, policyUpdatedAt: policy?.updatedAt ?? null };
  }

  async function authorize({ auth, serverId, tool, args = {}, sensitive, readOnly }) {
    if (!auth || !UUID.test(auth.accountId ?? "") || typeof auth.clientId !== "string" || !auth.clientId || !UUID.test(auth.grantId ?? "") || typeof auth.credentialId !== "string" || !auth.credentialId) throw failure("INVALID_APP_CREDENTIAL", "The app credential is invalid.", 401);
    const capability = policyCapability(tool);
    const grant = currentGrant(store.snapshot(), auth);
    if (!grant) throw failure("INVALID_APP_CREDENTIAL", "The app connection is no longer active.", 401);
    const revision = Number(grant.capabilityRevision ?? auth.grantRevision ?? 1);
    if (capability === "administration" && (revision < 2 || grant.canAdminister !== true)) throw failure("RECONSENT_REQUIRED", "Reconnect this app to enable account and panel administration.", 403);
    if (capability === "account-ssh" && (revision < 2 || grant.canUseAccountSsh !== true)) throw failure("RECONSENT_REQUIRED", "Reconnect this app to enable account SSH.", 403);
    const decision = effective({ accountId: auth.accountId, serverId, tool, args, sensitive, readOnly });
    if (decision.mode === "block") throw failure("POLICY_BLOCKED", decision.reason || "This action is blocked by your app access policy.", 403, { decision });
    const authorization = authorizationProof(auth, serverId, tool, args, decision);
    if (decision.mode === "allow") return { authorized: true, mode: "allow", decision, authorization };
    return {
      authorized: true,
      mode: "ask",
      askUser: true,
      instruction: "Ask the human to approve this exact action before invoking it. Invoke it only after they clearly approve.",
      decision,
      authorization,
    };
  }

  function revalidate({ auth, serverId, tool, args = {}, sensitive, readOnly, authorization }) {
    if (!authorization || authorization.accountId !== auth?.accountId || authorization.clientId !== auth?.clientId || authorization.grantId !== auth?.grantId || authorization.credentialId !== auth?.credentialId || authorization.serverId !== serverId || authorization.tool !== tool || authorization.digest !== approvalDigest(auth, serverId, tool, args)) throw failure("AUTHORIZATION_CHANGED", "This authorization no longer matches the requested action.", 403);
    const grant = currentGrant(store.snapshot(), auth);
    if (!grant) throw failure("INVALID_APP_CREDENTIAL", "The app connection is no longer active.", 401);
    const capability = policyCapability(tool), revision = Number(grant.capabilityRevision ?? auth.grantRevision ?? 1);
    if (capability === "administration" && (revision < 2 || grant.canAdminister !== true)) throw failure("RECONSENT_REQUIRED", "Reconnect this app to enable account and panel administration.", 403);
    if (capability === "account-ssh" && (revision < 2 || grant.canUseAccountSsh !== true)) throw failure("RECONSENT_REQUIRED", "Reconnect this app to enable account SSH.", 403);
    const decision = effective({ accountId: auth.accountId, serverId, tool, args, sensitive, readOnly });
    if (decision.mode === "block") throw failure("POLICY_BLOCKED", decision.reason || "This action is now blocked by your app access policy.", 403, { decision });
    if (authorization.policyFingerprint !== policyFingerprint(decision)) throw failure("AUTHORIZATION_CHANGED", "The app access policy changed after this action was approved.", 403, { decision });
    return { authorized: true, decision, authorization };
  }

  async function setPolicy({ accountId, serverId = null, tool, action = null, mode, acknowledgeSshRisk = false }) {
    if (!UUID.test(accountId ?? "") || (serverId !== null && !UUID.test(serverId)) || !(TOOL.test(tool ?? "") || /^\$(read|write|sensitive|ssh)$/.test(tool ?? "")) || (action !== null && !ACTION.test(action)) || !MODES.has(mode)) throw failure("INVALID_POLICY", "The app policy is invalid.", 400);
    if ((tool === "$ssh" || isAccountSshTool(tool)) && mode === "allow" && acknowledgeSshRisk !== true) throw failure("SSH_RISK_ACKNOWLEDGEMENT_REQUIRED", "Acknowledge the SSH access warning before permitting commands.", 400);
    return store.mutate((state) => {
      if (serverId && !currentConnection(state, accountId, serverId)) return null;
      const at = new Date().toISOString();
      let item = state.appPolicies.find((candidate) => candidate.accountId === accountId && (candidate.serverId ?? null) === serverId && candidate.tool === tool && (candidate.action ?? null) === action);
      const sshRiskAcknowledgedAt = (tool === "$ssh" || isAccountSshTool(tool)) && mode === "allow" ? at : undefined;
      if (!item) { item = { id: randomUUID(), accountId, serverId, tool, action, mode, createdAt: at, updatedAt: at, ...(sshRiskAcknowledgedAt ? { sshRiskAcknowledgedAt } : {}) }; state.appPolicies.push(item); }
      else Object.assign(item, { mode, updatedAt: at, ...(sshRiskAcknowledgedAt ? { sshRiskAcknowledgedAt } : {}) });
      recordEvent(state, "app.policy_changed", { accountId, serverId, tool, action, mode, policyId: item.id });
      return structuredClone(item);
    });
  }

  async function removePolicy({ accountId, serverId = null, tool, action = null }) {
    if (!UUID.test(accountId ?? "") || (serverId !== null && !UUID.test(serverId)) || !(TOOL.test(tool ?? "") || /^\$(read|write|sensitive|ssh)$/.test(tool ?? "")) || (action !== null && !ACTION.test(action))) throw failure("INVALID_POLICY", "The app policy is invalid.", 400);
    return store.mutate((state) => {
      if (serverId && !currentConnection(state, accountId, serverId)) return null;
      const index = state.appPolicies.findIndex((candidate) => candidate.accountId === accountId && (candidate.serverId ?? null) === serverId && candidate.tool === tool && (candidate.action ?? null) === action);
      if (index < 0) return { removed: false, policy: null };
      const [item] = state.appPolicies.splice(index, 1);
      recordEvent(state, "app.policy_reset", { accountId, serverId, tool, action, policyId: item.id, previousMode: item.mode });
      return { removed: true, policy: structuredClone(item) };
    });
  }

  async function decideBrowserApproval({ accountId, opaque, decision }) {
    if (!UUID.test(accountId ?? "") || !/^[A-Za-z0-9_-]{32}$/.test(opaque ?? "") || !["approved", "denied"].includes(decision)) return false;
    const wanted = createHash("sha256").update(opaque).digest("hex");
    return store.mutate((state) => {
      prune(state, Date.now());
      const item = state.appApprovals.find((candidate) => candidate.accountId === accountId && candidate.opaqueHash === wanted && candidate.status === "pending" && candidate.expiresAt > Date.now());
      if (!item || !currentConnection(state, accountId, item.serverId) || !currentGrant(state, item)) return false;
      item.status = decision; item.decidedAt = Date.now();
      recordEvent(state, `app.approval_${decision}`, { accountId, serverId: item.serverId, tool: item.tool, action: item.action, grantId: item.grantId, approvalId: item.id });
      return true;
    });
  }

  function getBrowserApproval({ accountId, opaque }) {
    if (!UUID.test(accountId ?? "") || !/^[A-Za-z0-9_-]{32}$/.test(opaque ?? "")) return null;
    const wanted = createHash("sha256").update(opaque).digest("hex");
    const state = store.snapshot();
    const item = state.appApprovals.find((candidate) => candidate.accountId === accountId && candidate.opaqueHash === wanted && candidate.status === "pending" && candidate.expiresAt > Date.now());
    if (!item || !currentConnection(state, accountId, item.serverId) || !currentGrant(state, item) || typeof secret !== "string" || secret.length < 32) return null;
    try {
      const args = openApprovalArgs(item.encryptedArgs, secret, item);
      const grant = currentGrant(state, item);
      return { id: item.id, serverId: item.serverId, tool: item.tool, action: item.action, expiresAt: item.expiresAt, clientName: grant.clientName || "Connected app", reviewFields: reviewFields(item.tool, args) };
    } catch { return null; }
  }

  return { effective, authorize, revalidate, setPolicy, removePolicy, getBrowserApproval, decideBrowserApproval };
}
