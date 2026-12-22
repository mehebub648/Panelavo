/**
 * Kinds of alert a Super Admin can switch off, matched by event-name prefix.
 * An event outside every topic, such as a test notification, is always sent.
 * Shared by the server and the settings screen, so it holds plain data only.
 */
export const NOTIFICATION_TOPICS = [
  {
    id: "uptime",
    group: "Websites",
    label: "Website down or back up",
    prefixes: ["uptime"],
  },
  {
    id: "ssl",
    group: "Websites",
    label: "TLS certificate expires soon",
    prefixes: ["ssl"],
  },
  {
    id: "deployments",
    group: "Websites",
    label: "Deployment failed",
    prefixes: ["deployments"],
  },
  {
    id: "backups",
    group: "Websites",
    label: "Scheduled backup failed",
    prefixes: ["backups"],
  },
  {
    id: "site-moves",
    group: "Websites",
    label: "Website move ready, finished or stopped",
    prefixes: ["site-moves"],
  },
  {
    id: "resources",
    group: "Server",
    label: "CPU, memory or disk over its threshold",
    prefixes: ["resources"],
  },
  {
    id: "storage",
    group: "Server",
    label: "Disk space running low",
    prefixes: ["storage"],
  },
  {
    id: "maintenance",
    group: "Server",
    label: "Security updates or a reboot pending",
    prefixes: ["server.maintenance"],
  },
  {
    id: "server-expiry",
    group: "Server",
    label: "Server expiry date approaching",
    prefixes: ["server.expiry"],
  },
  {
    id: "database-gateway",
    group: "Server",
    label: "Database gateway degraded",
    prefixes: ["database-gateway"],
  },
  {
    id: "panel-updates",
    group: "Server",
    label: "Panelavo update available",
    prefixes: ["panel.update"],
  },
  {
    id: "sign-in",
    group: "Security",
    label: "Sign-in attempts blocked",
    prefixes: ["security.sign-in"],
  },
  {
    id: "super-admins",
    group: "Security",
    label: "New Super Admin",
    prefixes: ["security.super-admin"],
  },
] as const;

export type NotificationTopicId = (typeof NOTIFICATION_TOPICS)[number]["id"];

export const NOTIFICATION_TOPIC_IDS = NOTIFICATION_TOPICS.map(
  (topic) => topic.id,
) as [NotificationTopicId, ...NotificationTopicId[]];

export function notificationTopic(event: string) {
  return NOTIFICATION_TOPICS.find((topic) =>
    topic.prefixes.some(
      (prefix) => event === prefix || event.startsWith(`${prefix}.`),
    ),
  );
}
