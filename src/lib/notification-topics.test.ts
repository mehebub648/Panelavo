import { describe, expect, it } from "vitest";
import {
  NOTIFICATION_TOPIC_IDS,
  notificationTopic,
} from "./notification-topics";

describe("notification topics", () => {
  it("files every event Panelavo sends under one topic", () => {
    const events: Record<string, string> = {
      "uptime.down": "uptime",
      "uptime.recovery": "uptime",
      "ssl.expiring": "ssl",
      "deployments.failed": "deployments",
      "backups.failed": "backups",
      "resources.cpu.alert": "resources",
      "resources.disk.recovery": "resources",
      "storage.pressure": "storage",
      "storage.recovery": "storage",
      "server.maintenance": "maintenance",
      "database-gateway.degraded": "database-gateway",
      "panel.update.available": "panel-updates",
      "security.sign-in.password-blocked": "sign-in",
      "security.sign-in.two-factor-blocked": "sign-in",
      "security.super-admin.added": "super-admins",
    };
    for (const [event, topic] of Object.entries(events))
      expect(notificationTopic(event)?.id, event).toBe(topic);
  });

  it("leaves test notifications and look-alike names outside every topic", () => {
    expect(notificationTopic("notifications.test")).toBeUndefined();
    expect(notificationTopic("uptimes.down")).toBeUndefined();
    expect(notificationTopic("server.maintenances")).toBeUndefined();
  });

  it("has unique topic ids", () => {
    expect(new Set(NOTIFICATION_TOPIC_IDS).size).toBe(
      NOTIFICATION_TOPIC_IDS.length,
    );
  });
});
