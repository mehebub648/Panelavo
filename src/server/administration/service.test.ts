import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPanelSettings: vi.fn(),
  getSecuritySettings: vi.fn(),
  getMonitoringSettings: vi.fn(),
  getNotificationSettings: vi.fn(),
  listServerConnections: vi.fn(),
  saveNotificationSettings: vi.fn(),
  saveMonitoringSettings: vi.fn(),
  setSecuritySettings: vi.fn(),
  setUpdateRepository: vi.fn(),
  validateUpdateRepository: vi.fn((value: string) => value),
  getPanelAddressState: vi.fn(),
  changePanelAddress: vi.fn(),
  manageServerConnections: vi.fn(),
  parseFleetOrigin: vi.fn((value: string) => value),
  sendNotification: vi.fn(),
}));

vi.mock("@/server/cloudpanel", () => ({ getCloudPanelClient: vi.fn(() => ({ getVpnState: vi.fn(), manageVpn: vi.fn() })) }));
vi.mock("@/server/fleet/address", () => ({ changePanelAddress: mocks.changePanelAddress }));
vi.mock("@/server/fleet/connections", () => ({ listServerConnections: mocks.listServerConnections, manageServerConnections: mocks.manageServerConnections }));
vi.mock("@/server/fleet/network", () => ({ parseFleetOrigin: mocks.parseFleetOrigin }));
vi.mock("@/server/monitoring/store", () => ({
  getMonitoringSettings: mocks.getMonitoringSettings,
  monitoringSettingsSchema: { parse: (value: unknown) => value },
  saveMonitoringSettings: mocks.saveMonitoringSettings,
}));
vi.mock("@/server/notifications/send", () => ({ sendNotification: mocks.sendNotification }));
vi.mock("@/server/notifications/store", () => ({ getNotificationSettings: mocks.getNotificationSettings, saveNotificationSettings: mocks.saveNotificationSettings }));
vi.mock("@/server/security/log", () => ({ readAuditEvents: vi.fn() }));
vi.mock("@/server/settings/panel-address-store", () => ({ getPanelAddressState: mocks.getPanelAddressState }));
vi.mock("@/server/settings/store", () => ({
  getPanelSettings: mocks.getPanelSettings,
  getSecuritySettings: mocks.getSecuritySettings,
  setSecuritySettings: mocks.setSecuritySettings,
  setUpdateRepository: mocks.setUpdateRepository,
}));
vi.mock("@/server/sites/panel-self", () => ({ getPanelPublicDomain: vi.fn(() => "panel.example.test") }));
vi.mock("@/server/updates/panel-updater", () => ({ getUpdateState: vi.fn(), queueUpdate: vi.fn(), validateUpdateRepository: mocks.validateUpdateRepository }));
vi.mock("@/server/vpn/schema", () => ({ vpnManageSchema: { parse: (value: unknown) => value } }));
vi.mock("./user-service", () => ({ listPanelUsers: vi.fn(), managePanelUser: vi.fn() }));

import { getAdministrationSettings, updateAdministrationSettings } from "./service";

const actor = {
  user: { id: "1", username: "owner", displayName: "Owner", role: "admin", panelRole: "super-admin", status: true, mfa: false, sites: [], canCreateSites: true },
  cloudPanel: {},
  authentication: "mcp",
  credentialId: "credential",
} as never;

const notificationSettings = {
  smtp: { enabled: true, host: "mail.example.test", port: 587, secure: false, username: "owner", password: "smtp-private-value", from: "from@example.test", to: "to@example.test" },
  webhook: { enabled: true, url: "https://hooks.example.test/private/token?secret=value" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPanelSettings.mockResolvedValue({ baseDomain: "example.test", addressMode: "custom", updateRepository: "https://example.test/panel.git" });
  mocks.getSecuritySettings.mockResolvedValue({ sessionLifetimeMinutes: 60, passwordMinLength: 12, requireUppercase: false, requireLowercase: false, requireNumber: false, requireSymbol: false });
  mocks.getMonitoringSettings.mockResolvedValue({ resources: { enabled: true, cpu: 90, memory: 90, disk: 75, consecutiveSamples: 3 }, uptimeFailureSamples: 2, sslEnabled: true, sslDays: 14, updatesEnabled: true });
  mocks.getNotificationSettings.mockResolvedValue(notificationSettings);
  mocks.listServerConnections.mockResolvedValue({ outgoing: [], incoming: [] });
  mocks.getPanelAddressState.mockReturnValue({ origin: "https://panel.example.test", revision: 1 });
});

describe("native administration settings", () => {
  it("redacts SMTP credentials and the webhook path and query", async () => {
    const value = await getAdministrationSettings(actor);
    expect(value.notifications).toMatchObject({
      smtp: { hasPassword: true },
      webhook: { enabled: true, hasWebhook: true, origin: "https://hooks.example.test" },
    });
    const serialized = JSON.stringify(value);
    expect(serialized).not.toContain("smtp-private-value");
    expect(serialized).not.toContain("/private/token");
    expect(serialized).not.toContain("secret=value");
  });

  it("updates only non-secret notification fields while preserving stored destinations and credentials", async () => {
    await updateAdministrationSettings(actor, {
      notifications: {
        smtp: { enabled: false, host: "mail2.example.test", port: 465, secure: true, username: "new-owner", from: "new-from@example.test", to: "new-to@example.test" },
        webhook: { enabled: false },
      },
    });
    expect(mocks.saveNotificationSettings).toHaveBeenCalledWith({
      smtp: expect.objectContaining({ enabled: false, host: "mail2.example.test", password: "smtp-private-value" }),
      webhook: { enabled: false, url: "https://hooks.example.test/private/token?secret=value" },
    });
  });

  it("routes panel-address and connected-panel mutations through their existing validated services", async () => {
    await updateAdministrationSettings(actor, {
      panelAddress: { origin: "https://new-panel.example.test", confirmation: "new-panel.example.test" },
      connection: { action: "rename", id: "43ac18c4-e183-4e0b-9fcb-e333bb71e171", nickname: "Primary" },
    });
    expect(mocks.changePanelAddress).toHaveBeenCalledWith("https://new-panel.example.test", "https://panel.example.test", actor);
    expect(mocks.manageServerConnections).toHaveBeenCalledWith(actor, expect.objectContaining({ action: "rename" }), "https://panel.example.test");
  });
});
