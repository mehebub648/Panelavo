import { withActivity } from "@/server/activity/site-activity";
import type { PanelActor } from "@/server/auth/site-access";
import { revokeAllUserSessions } from "@/server/auth/session";
import { cloudRoleFor, setPanelAdmin } from "@/server/auth/panel-roles";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { revokeAllMcpConnections } from "@/server/mcp/oauth";
import { revokeAllApiTokens } from "@/server/auth/api-tokens";
import { revokeAllPasskeys } from "@/server/auth/passkeys";
import { sendNotification } from "@/server/notifications/send";
import type { CloudPanelUser, PanelRole } from "@/types/cloudpanel";

const PANEL_ROLES: PanelRole[] = ["super-admin", "manager", "admin", "user"];

export async function listPanelUsers(actor: PanelActor) {
  if (actor.user.panelRole !== "super-admin")
    throw new AppError("FORBIDDEN", "Users are available to Super Admins only.", 403);
  return getCloudPanelClient().listUsers(actor.cloudPanel);
}

async function managePanelUserNow(actor: PanelActor, submitted: Record<string, unknown>) {
  if (actor.user.panelRole !== "super-admin")
    throw new AppError("FORBIDDEN", "Users are available to Super Admins only.", 403);
  const input = { ...submitted };
  const action = String(input.action ?? "");
  const username = String(input.username ?? "").trim().toLowerCase();
  let panelRole: PanelRole | undefined;
  if (action === "add" || action === "update") {
    panelRole = PANEL_ROLES.find((role) => role === String(input.role ?? ""));
    if (!panelRole) throw new AppError("INVALID_REQUEST", "Unknown role.", 400);
    input.role = cloudRoleFor(panelRole);
  }
  const client = getCloudPanelClient();
  const target: CloudPanelUser | undefined = ["update", "reset-password", "delete"].includes(action)
    ? (await client.listUsers(actor.cloudPanel)).find((candidate) => candidate.username.toLowerCase() === username)
    : undefined;
  await client.manageUser(actor.cloudPanel, input);
  const revokeCredentials = ["reset-password", "delete"].includes(action) || (action === "update" && input.status === false);
  if (target && revokeCredentials) {
    await revokeAllUserSessions(target.username);
    await revokeAllPasskeys(target.id, target.username);
    await revokeAllMcpConnections(target.id, target.username);
    await revokeAllApiTokens(target.id, { includeDeployment: true });
  }
  if (panelRole) await setPanelAdmin(username, panelRole === "admin");
  if (action === "delete") await setPanelAdmin(username, false);
  const wasSuperAdmin =
    target?.panelRole === "super-admin" || target?.role === "admin";
  if (panelRole === "super-admin" && (action === "add" || !wasSuperAdmin))
    notifySuperAdminAdded(
      username,
      `${actor.user.username} ${action === "add" ? "created" : "promoted"} ${username} as a Super Admin.`,
    );
}

/** Alerts that an account gained full control of the panel and server. */
export function notifySuperAdminAdded(username: string, message: string) {
  void sendNotification({
    title: `New Super Admin: ${username}`,
    message: `${message} Super Admins control every website, user and server setting. If this was not expected, remove the role in Users.`,
    severity: "warning",
    event: "security.super-admin.added",
  }).catch(() => undefined);
}

// Server-wide, so only Super Admins see it in the activity log.
export function managePanelUser(actor: PanelActor, submitted: Record<string, unknown>) {
  const action = String(submitted.action ?? "change").slice(0, 40);
  const username = String(submitted.username ?? "").slice(0, 160);
  const verb: Record<string, string> = { add: "Added", create: "Added", update: "Changed", delete: "Deleted" };
  return withActivity(
    actor,
    null,
    { kind: "server", action: `users.${action}`, summary: `${verb[action] ?? `${action}:`} panel user ${username}`.trim() },
    () => managePanelUserNow(actor, submitted),
  );
}
