import { z } from "zod4";
import type { PanelActor } from "@/server/auth/site-access";
import {
  getAdministrationAudit, getAdministrationSettings, getAdministrationUpdate, getAdministrationUsers,
  getAdministrationVpn, installAdministrationUpdate, manageAdministrationVpn, updateAdministrationSettings,
  updateAdministrationUser, testAdministrationNotifications,
} from "@/server/administration/service";
import { manageSiteMoves, readSiteMoves } from "@/server/moves/assistant";

const security = z.object({ sessionLifetimeMinutes: z.number().int().min(15).max(10_080), passwordMinLength: z.number().int().min(12).max(128), requireUppercase: z.boolean(), requireLowercase: z.boolean(), requireNumber: z.boolean(), requireSymbol: z.boolean() }).strict();
const monitoring = z.object({
  resources: z.object({ enabled: z.boolean(), cpu: z.number().min(1).max(100), memory: z.number().min(1).max(100), disk: z.number().min(1).max(100), steal: z.number().min(1).max(100).optional(), consecutiveSamples: z.number().int().min(1).max(15) }).strict(),
  uptimeFailureSamples: z.number().int().min(1).max(10),
  sslEnabled: z.boolean(),
  sslDays: z.number().int().min(1).max(90),
  updatesEnabled: z.boolean(),
}).strict();
const notifications = z.object({
  smtp: z.object({ enabled: z.boolean(), host: z.string().trim().max(253), port: z.number().int().min(1).max(65_535), secure: z.boolean(), username: z.string().max(256), from: z.union([z.string().email().max(254), z.literal("")]), to: z.union([z.string().email().max(254), z.literal("")]) }).strict(),
  webhook: z.object({ enabled: z.boolean() }).strict(),
}).strict();
const userMutation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("update"), username: z.string().min(1).max(160), role: z.enum(["super-admin", "manager", "admin", "user"]), status: z.boolean(), sites: z.array(z.string().min(1).max(253)).max(500) }).strict(),
  z.object({ action: z.literal("delete"), username: z.string().min(1).max(160) }).strict(),
]);
const safeVpn = z.discriminatedUnion("action", [
  z.object({ action: z.literal("install"), endpoint: z.string().min(1).max(253), listenPort: z.number().int().min(1024).max(65535), ipv4Cidr: z.string().min(1).max(32), dns: z.array(z.string().min(1).max(64)).min(1).max(4), confirmation: z.literal("INSTALL VPN") }).strict(),
  z.object({ action: z.literal("start") }).strict(),
  z.object({ action: z.literal("stop"), confirmation: z.literal("STOP VPN") }).strict(),
  z.object({ action: z.literal("restart"), confirmation: z.literal("RESTART VPN") }).strict(),
  z.object({ action: z.literal("uninstall"), confirmation: z.literal("UNINSTALL VPN") }).strict(),
  z.object({ action: z.literal("rename-device"), deviceId: z.string().regex(/^[a-f0-9]{16}$/), name: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("revoke-device"), deviceId: z.string().regex(/^[a-f0-9]{16}$/), confirmation: z.literal("REVOKE DEVICE") }).strict(),
]);

const moveId = z.string().uuid().describe("The id of a move from panelavo_list_site_moves.");
const moveStep = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check"), moveId }).strict(),
  z.object({ action: z.literal("copy"), moveId, digest: z.string().regex(/^[0-9a-f]{64}$/).describe("review.digest of the check the user has seen."), agreed: z.boolean().describe("True only after the user agreed to every notice of the check.") }).strict(),
  z.object({ action: z.literal("switch"), moveId, acceptLongDowntime: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("return"), moveId, confirmation: z.string().min(1).max(253).describe("The website's address on this server.") }).strict(),
  z.object({ action: z.literal("cancel"), moveId }).strict(),
  z.object({ action: z.literal("finish"), moveId }).strict(),
  z.object({ action: z.literal("point-dns"), moveId, name: z.string().min(1).max(253), replace: z.boolean().optional(), removeIpv6: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("end-access"), domain: z.string().min(1).max(253).describe("A website of this server that was shared with another one.") }).strict(),
]);

export const administrationToolDefinitions = [
  { name: "panelavo_list_users", title: "List server users", description: "List non-secret local user identities, roles, status, MFA state and assigned websites. Password, recovery and invitation material is never returned.", schema: z.object({}).strict(), readOnly: true, run: (actor: PanelActor) => getAdministrationUsers(actor) },
  { name: "panelavo_manage_user", title: "Manage a server user", description: "Change a user's role, status or website assignments, or delete the account. Password reset, MFA, recovery and invitations remain browser-only.", schema: userMutation, readOnly: false, destructive: true, run: (actor: PanelActor, input: z.infer<typeof userMutation>) => updateAdministrationUser(actor, input) },
  { name: "panelavo_get_panel_settings", title: "Read server settings", description: "Read non-secret Panelavo settings, security and monitoring policy, redacted notification status and panel address.", schema: z.object({}).strict(), readOnly: true, run: (actor: PanelActor) => getAdministrationSettings(actor) },
  { name: "panelavo_update_panel_settings", title: "Update server settings", description: "Change security, monitoring, public update repository, non-secret notification fields or panel address. Existing notification secrets are preserved; adding or changing them remains browser-only.", schema: z.object({
    security: security.optional(),
    updateRepository: z.string().max(2048).optional(),
    monitoring: monitoring.optional(),
    notifications: notifications.optional(),
    panelAddress: z.object({ origin: z.string().max(300), confirmation: z.string().max(253) }).strict().optional(),
  }).strict().refine((value) => Object.values(value).some((item) => item !== undefined), "Choose a setting to update."), readOnly: false, run: (actor: PanelActor, input: Parameters<typeof updateAdministrationSettings>[1]) => updateAdministrationSettings(actor, input) },
  { name: "panelavo_test_notifications", title: "Test server notifications", description: "Send one test through the already configured notification channels without returning or changing their credentials.", schema: z.object({}).strict(), readOnly: false, run: (actor: PanelActor) => testAdministrationNotifications(actor) },
  { name: "panelavo_get_update_status", title: "Check Panelavo updates", description: "Read installed and available Panelavo release status. Set checkRemote to refresh the configured public update channel.", schema: z.object({ checkRemote: z.boolean().default(false) }).strict(), readOnly: true, run: (actor: PanelActor, input: { checkRemote: boolean }) => getAdministrationUpdate(actor, input.checkRemote) },
  { name: "panelavo_install_update", title: "Install the available Panelavo update", description: "Queue the validated available Panelavo release through the existing non-root updater.", schema: z.object({}).strict(), readOnly: false, run: (actor: PanelActor) => installAdministrationUpdate(actor) },
  { name: "panelavo_get_vpn", title: "Read server VPN", description: "Read non-secret VPN service, diagnostics and device status. Private keys and client configurations are never returned.", schema: z.object({}).strict(), readOnly: true, run: (actor: PanelActor) => getAdministrationVpn(actor) },
  { name: "panelavo_manage_vpn", title: "Manage server VPN", description: "Manage VPN service and non-secret device state. Creating or rotating device credentials remains browser-only.", schema: safeVpn, readOnly: false, destructive: true, run: (actor: PanelActor, input: z.infer<typeof safeVpn>) => manageAdministrationVpn(actor, input as Parameters<typeof manageAdministrationVpn>[1]) },
  { name: "panelavo_list_site_moves", title: "List website moves", description: "Read moves of websites between this server and another Panelavo server: state, check result, progress, expected downtime and report. Pass moveId for one incoming move with its DNS records and log. Connecting two servers stays in the browser: Websites, Receive a website on the new server.", schema: z.object({ moveId: moveId.optional() }).strict(), readOnly: true, run: (actor: PanelActor, input: { moveId?: string }) => readSiteMoves(actor, input) },
  { name: "panelavo_manage_site_move", title: "Move a website", description: "Carry out a step of a website move on the new server: check, copy, switch (the website goes offline for the estimated time), return to the old server (loses changes made since the switch), cancel, finish and point-dns. end-access runs on the old server. Steps continue in the background; follow them with panelavo_list_site_moves.", schema: moveStep, readOnly: false, destructive: true, run: (actor: PanelActor, input: z.infer<typeof moveStep>) => manageSiteMoves(actor, input) },
  { name: "panelavo_read_audit_log", title: "Read the server audit log", description: "Read the verified, redacted Panelavo audit ledger with bounded filters and pagination.", schema: z.object({ page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(100).optional(), action: z.string().max(160).optional(), actor: z.string().max(200).optional(), target: z.string().max(300).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional(), result: z.enum(["success", "failure"]).optional(), search: z.string().max(300).optional() }).strict(), readOnly: true, run: (actor: PanelActor, input: Parameters<typeof getAdministrationAudit>[1]) => getAdministrationAudit(actor, input) },
] as const;
