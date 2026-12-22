export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [backups, monitoring, gateway, storage, registration, notifications, moves] = await Promise.all([
      import("@/server/backups/scheduler"),
      import("@/server/monitoring/scheduler"),
      import("@/server/system/database-gateway-scheduler"),
      import("@/server/system/storage-hygiene"),
      import("@/server/registration/scheduler"),
      import("@/server/notifications/send"),
      import("@/server/moves/scheduler"),
    ]);
    (await import("@/server/monitoring/panel-uptime")).ensurePanelUptimeRecorder();
    backups.ensureBackupScheduler();
    monitoring.ensureMonitoringScheduler();
    gateway.ensureDatabaseGatewayScheduler();
    storage.ensureStorageHygieneScheduler();
    registration.ensureRegistrationScheduler();
    moves.ensureMoveScheduler();
    void notifications.resumeNotificationRetries().catch(() => undefined);
  }
}
