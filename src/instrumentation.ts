export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [backups, monitoring, gateway, storage, fleet, registration, notifications] = await Promise.all([
      import("@/server/backups/scheduler"),
      import("@/server/monitoring/scheduler"),
      import("@/server/system/database-gateway-scheduler"),
      import("@/server/system/storage-hygiene"),
      import("@/server/fleet/scheduler"),
      import("@/server/registration/scheduler"),
      import("@/server/notifications/send"),
    ]);
    backups.ensureBackupScheduler();
    monitoring.ensureMonitoringScheduler();
    gateway.ensureDatabaseGatewayScheduler();
    storage.ensureStorageHygieneScheduler();
    fleet.ensureFleetScheduler();
    registration.ensureRegistrationScheduler();
    void notifications.resumeNotificationRetries().catch(() => undefined);
  }
}
