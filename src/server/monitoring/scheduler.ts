import { connect } from "node:tls";
import { ensureResourceSampler } from "@/server/system/resource-history";
import { sendNotification } from "@/server/notifications/send";
import { getUpdateState } from "@/server/updates/panel-updater";
import { getHostMaintenanceStatus } from "@/server/cloudpanel/live-client";
import { trackSchedulerCycle } from "@/server/health/scheduler-progress";
import {
  claimServerExpiryAlert,
  getServerProfile,
  serverDisplayIdentity,
} from "@/server/settings/store";
import { describeServerExpiry, serverExpiry } from "@/lib/server-expiry";
import { recordUptimeChecks, type UptimeCheck } from "./uptime-history";
import {
  claimDueUptime,
  getUpdateMonitorState,
  saveUpdateMonitorState,
  updateSslState,
  updateUptimeState,
} from "./store";

const INTERVAL_MS = 60_000;
const UPDATE_INTERVAL_MS = 6 * 60 * 60_000;
type State = {
  timer?: NodeJS.Timeout;
  running: boolean;
  maintenanceCheckedAt?: number;
  maintenanceAlertedAt?: number;
};
const globals = globalThis as typeof globalThis & {
  __panelMonitoringScheduler?: State;
};
const state = (globals.__panelMonitoringScheduler ??= { running: false });

export async function probeSite(domain: string) {
  try {
    const started = performance.now();
    const response = await fetch(`https://${domain}/`, {
      method: "GET",
      redirect: "manual",
      headers: { "user-agent": "Panelavo-Uptime/1" },
      signal: AbortSignal.timeout(12_000),
    });
    // Time to the response headers, including DNS and TLS.
    const ms = Math.round(performance.now() - started);
    const up = response.status >= 200 && response.status < 400;
    await response.body?.cancel().catch(() => undefined);
    return {
      up,
      statusCode: response.status,
      message: up ? undefined : `HTTP ${response.status}`,
      ms,
    };
  } catch (error) {
    return {
      up: false,
      message:
        error instanceof Error ? error.message.slice(0, 200) : "Request failed",
    };
  }
}

export function certificateExpiry(domain: string): Promise<Date> {
  return new Promise((resolve, reject) => {
    const socket = connect(
      {
        host: domain,
        port: 443,
        servername: domain,
        rejectUnauthorized: true,
        timeout: 12_000,
      },
      () => {
        const certificate = socket.getPeerCertificate();
        socket.end();
        const expiry = new Date(certificate.valid_to);
        if (!certificate.valid_to || Number.isNaN(expiry.getTime()))
          reject(new Error("Certificate expiry was unavailable."));
        else resolve(expiry);
      },
    );
    socket.once("timeout", () =>
      socket.destroy(new Error("TLS probe timed out.")),
    );
    socket.once("error", reject);
  });
}

async function checkSite(
  { domain, settings }: Awaited<ReturnType<typeof claimDueUptime>>[number],
  checks: UptimeCheck[],
) {
  const probe = await probeSite(domain);
  checks.push({ domain, at: Date.now(), up: probe.up, ms: probe.ms });
  const result = await updateUptimeState(domain, (current) => {
    const failures = probe.up ? 0 : current.failures + 1;
    const down = !probe.up && failures >= settings.uptimeFailureSamples;
    const event =
      down && !current.alerted
        ? "down"
        : probe.up && current.alerted
          ? "recovery"
          : undefined;
    return {
      state: {
        ...current,
        status: probe.up ? "up" : down ? "down" : current.status,
        statusCode: probe.statusCode,
        message: probe.message,
        failures,
        alerted: down ? true : probe.up ? false : current.alerted,
      },
      event,
    };
  });
  if (result.event)
    await sendNotification({
      title:
        result.event === "down" ? `${domain} is down` : `${domain} recovered`,
      message:
        result.state.message ||
        (result.event === "recovery"
          ? "The HTTPS check is succeeding again."
          : "The HTTPS check failed."),
      severity: result.event === "down" ? "critical" : "recovery",
      event: `uptime.${result.event}`,
      site: domain,
    });
  if (
    settings.sslEnabled &&
    (!result.state.sslCheckedAt ||
      Date.now() - new Date(result.state.sslCheckedAt).getTime() >=
        UPDATE_INTERVAL_MS)
  ) {
    try {
      const expiry = await certificateExpiry(domain);
      const days = Math.ceil((expiry.getTime() - Date.now()) / 86_400_000);
      if (
        await updateSslState(
          domain,
          expiry.toISOString(),
          days < settings.sslDays,
        )
      )
        await sendNotification({
          title: `${domain} TLS certificate expires soon`,
          message: `The certificate expires in ${days} day${days === 1 ? "" : "s"} (${expiry.toISOString()}).`,
          severity: "warning",
          event: "ssl.expiring",
          site: domain,
        });
    } catch {
      /* A failed HTTPS probe already covers unreachable TLS. */
    }
  }
}

async function checkUptime() {
  const due = await claimDueUptime();
  const checks: UptimeCheck[] = [];
  let cursor = 0;
  let failures = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, due.length) }, async () => {
      while (cursor < due.length) {
        const item = due[cursor++];
        // Isolate each site's network, notification, and persistence failures.
        await checkSite(item, checks).catch(() => {
          failures += 1;
        });
      }
    }),
  );
  // One write for the whole pass, not one per website.
  await recordUptimeChecks(checks).catch(() => {
    failures += 1;
  });
  if (failures > 0)
    throw new Error("One or more website checks could not be saved.");
}

async function checkUpdates() {
  const monitor = await getUpdateMonitorState();
  if (
    !monitor.settings.updatesEnabled ||
    (monitor.state.lastCheckAt &&
      Date.now() - new Date(monitor.state.lastCheckAt).getTime() <
        UPDATE_INTERVAL_MS)
  )
    return;
  const update = await getUpdateState(true);
  const available = update.status === "available" && update.remoteCommit;
  if (available && monitor.state.alertedCommit !== update.remoteCommit)
    await sendNotification({
      title: "Panelavo update available",
      message: `Panelavo v${update.remoteVersion || "unknown"} is available from the configured ${update.branch} update channel.`,
      severity: "info",
      event: "panel.update.available",
    });
  await saveUpdateMonitorState({
    lastCheckAt: new Date().toISOString(),
    alertedCommit: available ? update.remoteCommit : undefined,
  });
}

async function checkHostMaintenance() {
  const now = Date.now();
  if (
    state.maintenanceCheckedAt &&
    now - state.maintenanceCheckedAt < UPDATE_INTERVAL_MS
  )
    return;
  const maintenance = await getHostMaintenanceStatus();
  state.maintenanceCheckedAt = now;
  const needsAttention =
    maintenance.rebootRequired ||
    maintenance.securityUpdates > 0 ||
    !maintenance.unattendedUpgrades;
  if (
    needsAttention &&
    (!state.maintenanceAlertedAt ||
      now - state.maintenanceAlertedAt >= 24 * 60 * 60_000)
  ) {
    state.maintenanceAlertedAt = now;
    await sendNotification({
      title: maintenance.rebootRequired
        ? "Server reboot is required"
        : "Server maintenance needs attention",
      message: maintenance.rebootRequired
        ? "A restart is required to finish installed operating-system updates."
        : `${maintenance.securityUpdates} security update${maintenance.securityUpdates === 1 ? " is" : "s are"} pending. Automatic security updates are ${maintenance.unattendedUpgrades ? "enabled" : "not fully enabled"}.`,
      severity: maintenance.rebootRequired ? "critical" : "warning",
      event: "server.maintenance",
    });
  }
}

// Notifies once as the server enters each of the warning (60 days), critical
// (14 days) and expired stages for the configured date; a renewal that moves
// the date starts over.
export async function checkServerExpiry(now = Date.now()) {
  const profile = await getServerProfile();
  const { expiresOn } = profile;
  const { nickname } = serverDisplayIdentity(profile);
  const expiry = serverExpiry(expiresOn, now);
  if (!expiry || expiry.level === "ok") return;
  if (!(await claimServerExpiryAlert(expiry.date, expiry.level))) return;
  const name = nickname || "This server";
  await sendNotification({
    title:
      expiry.level === "expired"
        ? `${name} has expired`
        : `${name} expires in ${expiry.days} day${expiry.days === 1 ? "" : "s"}`,
    message: `${describeServerExpiry(expiry)} (expiry date ${expiry.date}). Renew it, then update the date in Panel settings → Server identity.`,
    severity: expiry.level === "warning" ? "warning" : "critical",
    event: `server.expiry.${expiry.level}`,
  });
}

export async function runMonitoringScheduler() {
  if (state.running) return;
  state.running = true;
  try {
    await trackSchedulerCycle("monitoring", async () => {
      await checkUptime();
      const checks = await Promise.allSettled([
        checkUpdates(),
        checkHostMaintenance(),
        checkServerExpiry(),
      ]);
      if (checks.some((result) => result.status === "rejected"))
        throw new Error("One or more monitoring checks failed.");
    });
  } finally {
    state.running = false;
  }
}
export function ensureMonitoringScheduler() {
  void ensureResourceSampler();
  if (state.timer) return;
  state.timer = setInterval(
    () => void runMonitoringScheduler().catch(() => undefined),
    INTERVAL_MS,
  );
  state.timer.unref?.();
  void runMonitoringScheduler().catch(() => undefined);
}
