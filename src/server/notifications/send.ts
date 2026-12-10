import { createHash } from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import { getNotificationSettings, type NotificationSettings } from "./store";

export type Notification = {
  title: string;
  message: string;
  severity: "info" | "warning" | "critical" | "recovery";
  event: string;
  site?: string;
};

// One pooled SMTP connection is reused across a burst of alerts (for example a
// monitoring tick that reports several sites) and closed after a quiet period,
// or as soon as the SMTP settings change.
export const SMTP_IDLE_CLOSE_MS = 60_000;
let pooled: { fingerprint: string; transport: Transporter; idleTimer?: NodeJS.Timeout } | null = null;

function smtpFingerprint(smtp: NotificationSettings["smtp"]) {
  return createHash("sha256")
    .update(JSON.stringify([smtp.host, smtp.port, smtp.secure, smtp.username, smtp.password]))
    .digest("hex");
}

function closePooledTransport() {
  if (!pooled) return;
  clearTimeout(pooled.idleTimer);
  pooled.transport.close();
  pooled = null;
}

function smtpTransport(smtp: NotificationSettings["smtp"]) {
  const fingerprint = smtpFingerprint(smtp);
  if (pooled?.fingerprint !== fingerprint) {
    closePooledTransport();
    pooled = {
      fingerprint,
      transport: nodemailer.createTransport({
        pool: true,
        maxConnections: 1,
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: smtp.username ? { user: smtp.username, pass: smtp.password } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      }),
    };
  }
  clearTimeout(pooled.idleTimer);
  pooled.idleTimer = setTimeout(closePooledTransport, SMTP_IDLE_CLOSE_MS);
  pooled.idleTimer.unref?.();
  return pooled.transport;
}

export async function sendNotification(notification: Notification) {
  const settings = await getNotificationSettings();
  if (!settings) return { configured: false, email: null, webhook: null };
  const occurredAt = new Date().toISOString();
  const email = settings.smtp.enabled
    ? smtpTransport(settings.smtp)
        .sendMail({
          from: settings.smtp.from,
          to: settings.smtp.to,
          subject: `[Panelavo] ${notification.title}`,
          text: `${notification.message}\n\nSeverity: ${notification.severity}\nEvent: ${notification.event}${notification.site ? `\nSite: ${notification.site}` : ""}\nTime: ${occurredAt}`,
        })
        .then(() => true, () => false)
    : Promise.resolve(null);
  const webhook = settings.webhook.enabled
    ? fetch(settings.webhook.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...notification,
          occurredAt,
          text: `${notification.title}: ${notification.message}`,
          content: `**${notification.title}**\n${notification.message}`,
        }),
        signal: AbortSignal.timeout(15_000),
      }).then((response) => response.ok, () => false)
    : Promise.resolve(null);
  const [emailResult, webhookResult] = await Promise.all([email, webhook]);
  return { configured: true, email: emailResult, webhook: webhookResult };
}
