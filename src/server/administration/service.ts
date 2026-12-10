import type { PanelActor } from "@/server/auth/site-access";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { changePanelAddress } from "@/server/fleet/address";
import { listServerConnections, manageServerConnections } from "@/server/fleet/connections";
import { parseFleetOrigin } from "@/server/fleet/network";
import { getMonitoringSettings, monitoringSettingsSchema, saveMonitoringSettings, type MonitoringSettings } from "@/server/monitoring/store";
import { sendNotification } from "@/server/notifications/send";
import { getNotificationSettings, saveNotificationSettings } from "@/server/notifications/store";
import { readAuditEvents, type AuditQuery } from "@/server/security/log";
import { getPanelAddressState } from "@/server/settings/panel-address-store";
import { getPanelSettings, getSecuritySettings, setSecuritySettings, setUpdateRepository, type SecuritySettings } from "@/server/settings/store";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { getUpdateState, queueUpdate, validateUpdateRepository } from "@/server/updates/panel-updater";
import { vpnManageSchema } from "@/server/vpn/schema";
import type { VpnManageInput } from "@/types/vpn";
import { listPanelUsers, managePanelUser } from "./user-service";

function requireSuperAdmin(actor: PanelActor) {
  if (actor.user.panelRole !== "super-admin")
    throw new AppError("FORBIDDEN", "Server administration requires a live Super Admin account.", 403);
}

function panelOrigin() {
  const domain = getPanelPublicDomain();
  if (!domain)
    throw new AppError("INTERNAL_ERROR", "The selected server has no public panel address.", 503);
  return `https://${domain}`;
}

export async function getAdministrationSettings(actor: PanelActor) {
  requireSuperAdmin(actor);
  const [panel, security, monitoring, notificationSettings, connections] = await Promise.all([
    getPanelSettings(), getSecuritySettings(), getMonitoringSettings(), getNotificationSettings(), listServerConnections(),
  ]);
  const webhookUrl = notificationSettings?.webhook.url;
  const webhookOrigin = webhookUrl ? new URL(webhookUrl).origin : null;
  const publicSmtp = notificationSettings ? {
    enabled: notificationSettings.smtp.enabled,
    host: notificationSettings.smtp.host,
    port: notificationSettings.smtp.port,
    secure: notificationSettings.smtp.secure,
    username: notificationSettings.smtp.username,
    from: notificationSettings.smtp.from,
    to: notificationSettings.smtp.to,
    hasPassword: Boolean(notificationSettings.smtp.password),
  } : null;
  const address = getPanelAddressState();
  return {
    panel,
    security,
    monitoring,
    notifications: notificationSettings ? {
      smtp: publicSmtp,
      webhook: { enabled: notificationSettings.webhook.enabled, hasWebhook: Boolean(webhookUrl), origin: webhookOrigin },
    } : null,
    panelAddress: { origin: panelOrigin(), pendingOrigin: address.pending?.origin },
    connections,
    browserOnly: {
      notificationSecrets: "/settings",
      connectServer: "/connections",
    },
  };
}

type PublicNotificationUpdate = {
  smtp: { enabled: boolean; host: string; port: number; secure: boolean; username: string; from: string; to: string };
  webhook: { enabled: boolean };
};

type ConnectionUpdate =
  | { action: "rename"; id: string; nickname: string }
  | { action: "disconnect"; id: string; direction: "outgoing" | "incoming"; confirmation: "DISCONNECT SERVER" };

export async function updateAdministrationSettings(actor: PanelActor, input: {
  security?: SecuritySettings;
  updateRepository?: string;
  monitoring?: MonitoringSettings;
  notifications?: PublicNotificationUpdate;
  panelAddress?: { origin: string; confirmation: string };
  connection?: ConnectionUpdate;
}) {
  requireSuperAdmin(actor);
  if (input.security) await setSecuritySettings(input.security);
  if (input.updateRepository !== undefined)
    await setUpdateRepository(validateUpdateRepository(input.updateRepository));
  if (input.monitoring) await saveMonitoringSettings(monitoringSettingsSchema.parse(input.monitoring));
  if (input.notifications) {
    const current = await getNotificationSettings();
    if (!current)
      throw new AppError("INVALID_REQUEST", "Configure notification destinations and credentials in the browser first.", 409);
    await saveNotificationSettings({
      smtp: { ...input.notifications.smtp, password: current.smtp.password },
      webhook: { enabled: input.notifications.webhook.enabled, url: current.webhook.url },
    });
  }
  if (input.panelAddress) {
    const origin = parseFleetOrigin(input.panelAddress.origin);
    if (input.panelAddress.confirmation !== new URL(origin).hostname)
      throw new AppError("INVALID_REQUEST", "Type the new hostname exactly to confirm.", 400);
    await changePanelAddress(origin, panelOrigin(), actor);
  }
  if (input.connection)
    await manageServerConnections(actor, input.connection, panelOrigin());
  return getAdministrationSettings(actor);
}

export async function testAdministrationNotifications(actor: PanelActor) {
  requireSuperAdmin(actor);
  const result = await sendNotification({
    title: "Test notification",
    message: "Panelavo notification delivery is configured.",
    severity: "info",
    event: "notifications.test",
  });
  if (!result.configured || result.email === false || result.webhook === false)
    throw new AppError("SITE_UPDATE_FAILED", "One or more configured notification channels rejected the test.", 502);
  return result;
}

export async function getAdministrationUsers(actor: PanelActor) {
  requireSuperAdmin(actor);
  return { users: await listPanelUsers(actor), browserUrl: "/users", secretActions: ["invite", "reset-password", "mfa", "recovery"] };
}

export async function updateAdministrationUser(actor: PanelActor, input: { action: "update" | "delete"; username: string; role?: "super-admin" | "manager" | "admin" | "user"; status?: boolean; sites?: string[] }) {
  requireSuperAdmin(actor);
  await managePanelUser(actor, input);
  return { users: await listPanelUsers(actor) };
}

export async function getAdministrationUpdate(actor: PanelActor, checkRemote = false) {
  requireSuperAdmin(actor);
  return getUpdateState(checkRemote);
}

export async function installAdministrationUpdate(actor: PanelActor) {
  requireSuperAdmin(actor);
  return queueUpdate();
}

export async function getAdministrationVpn(actor: PanelActor) {
  requireSuperAdmin(actor);
  return getCloudPanelClient().getVpnState(actor.cloudPanel);
}

export async function manageAdministrationVpn(actor: PanelActor, input: VpnManageInput) {
  requireSuperAdmin(actor);
  if (["create-device", "rotate-device"].includes(input.action))
    throw new AppError("INVALID_REQUEST", "VPN device credentials are created only in the browser at /vpn.", 409);
  const result = await getCloudPanelClient().manageVpn(actor.cloudPanel, vpnManageSchema.parse(input));
  if (result.provisioning) throw new AppError("INVALID_REQUEST", "VPN credential material is available only in the browser.", 409);
  return result.state;
}

export async function getAdministrationAudit(actor: PanelActor, query: AuditQuery) {
  requireSuperAdmin(actor);
  return readAuditEvents(query);
}
