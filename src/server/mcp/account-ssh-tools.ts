import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod4";
import type { PanelActor } from "@/server/auth/site-access";
import { createHash } from "node:crypto";
import { AppError } from "@/server/cloudpanel/errors";
import { audit, auditContext } from "@/server/security/log";
import {
  getAccountSshAuthorization,
  prepareAccountSshCommand,
  requestAccountSshAuthorization,
  revokeAccountSshAuthorization,
} from "@/server/account-ssh";

export type AccountSshToolAuthContext = {
  hasAdminScope: boolean;
  confirmationManager?: unknown;
};
const objectResult = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { result: value },
});
function assertAvailable(actor: PanelActor, context: AccountSshToolAuthContext) {
  if (!context.hasAdminScope || actor.user.panelRole !== "super-admin") throw new AppError("FORBIDDEN", "This connection does not have Unix account SSH administration access.", 403);
}

/**
 * Account SSH reaches Unix accounts outside any website, root included, so
 * every call is audited with the account and a digest of the command (the
 * command itself may contain secrets).
 */
async function audited<T>(actor: PanelActor, tool: string, input: Record<string, unknown>, work: () => Promise<T>) {
  const details: Record<string, unknown> = { tool, credentialId: actor.credentialId };
  for (const key of ["id", "connectionId", "unixUser", "cwd", "timeoutSeconds"]) if (input[key] !== undefined) details[key] = input[key];
  if (typeof input.command === "string") {
    details.commandSha256 = createHash("sha256").update(input.command).digest("hex");
    details.commandLength = input.command.length;
  }
  const target = { type: "unix-account", ...(typeof input.unixUser === "string" ? { id: input.unixUser } : typeof input.id === "string" ? { id: input.id } : {}) };
  try {
    const value = await work();
    await audit("account_ssh.tool.called", "success", auditContext({ actor: actor.user, target, details }));
    return objectResult(value);
  } catch (error) {
    await audit("account_ssh.tool.called", "failure", auditContext({ actor: actor.user, target, error, details }));
    throw error;
  }
}

export function registerAccountSshTools(server: McpServer, actor: PanelActor, authContext: AccountSshToolAuthContext) {
  if (!authContext.hasAdminScope || actor.user.panelRole !== "super-admin") return;
  const id = z.object({ id: z.string().uuid() }).strict();
  server.registerTool("panelavo_request_account_ssh_authorization", {
    title: "Request Unix account SSH access",
    description: "Prepare a separately approved forced-key authorization for an exact Unix username, including root. A live local Super Admin must approve the displayed account, UID, host key and public-key fingerprint.",
    inputSchema: z.object({ connectionId: z.string().uuid(), cloudAccountId: z.string().min(1).max(128), cloudUsername: z.string().min(1).max(160), unixUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/i), publicKey: z.string().min(40).max(512) }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (input) => { assertAvailable(actor, authContext); return audited(actor, "requestAccountSshAuthorization", input as Record<string, unknown>, () => requestAccountSshAuthorization(actor, input)); });
  server.registerTool("panelavo_get_account_ssh_authorization", {
    title: "Inspect Unix account SSH access", description: "Return this connection's safe SSH authorization status, exact Unix account and pinned host identity. Private keys and command nonces are never returned.", inputSchema: id,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input) => { assertAvailable(actor, authContext); return audited(actor, "getAccountSshAuthorization", input as Record<string, unknown>, () => getAccountSshAuthorization(actor, input)); });
  server.registerTool("panelavo_revoke_account_ssh_authorization", {
    title: "Revoke Unix account SSH access", description: "Immediately block new commands and remove the exact forced public key. A failed remote cleanup remains visibly pending and cannot be used.", inputSchema: id,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input) => { assertAvailable(actor, authContext); return audited(actor, "revokeAccountSshAuthorization", input as Record<string, unknown>, () => revokeAccountSshAuthorization(actor, input)); });
  server.registerTool("panelavo_prepare_account_ssh_command", {
    title: "Prepare one Unix account SSH command", description: "Recheck the live Super Admin subject, grant, authorization, host key and Unix UID, then issue a one-use 60-second command nonce. Root commands have unrestricted operating-system power.",
    inputSchema: z.object({ id: z.string().uuid(), command: z.string().min(1).max(4000), cwd: z.string().min(1).max(512).optional(), timeoutSeconds: z.number().int().min(1).max(300).optional() }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (input) => { assertAvailable(actor, authContext); return audited(actor, "prepareAccountSshCommand", input as Record<string, unknown>, () => prepareAccountSshCommand(actor, input)); });
}
