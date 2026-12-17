export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [backups, monitoring, gateway, storage, registration, notifications] = await Promise.all([
      import("@/server/backups/scheduler"),
      import("@/server/monitoring/scheduler"),
      import("@/server/system/database-gateway-scheduler"),
      import("@/server/system/storage-hygiene"),
      import("@/server/registration/scheduler"),
      import("@/server/notifications/send"),
    ]);
    (await import("@/server/monitoring/panel-uptime")).ensurePanelUptimeRecorder();
    backups.ensureBackupScheduler();
    monitoring.ensureMonitoringScheduler();
    gateway.ensureDatabaseGatewayScheduler();
    storage.ensureStorageHygieneScheduler();
    registration.ensureRegistrationScheduler();
    void notifications.resumeNotificationRetries().catch(() => undefined);
  }
}
