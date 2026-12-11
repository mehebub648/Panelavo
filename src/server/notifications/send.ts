import { createHash } from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import { notificationTopic } from "@/lib/notification-topics";
import { getNotificationSettings, type NotificationSettings } from "./store";
import {
  claimRetry,
  pendingRetries,
  recordDelivery,
  updateDelivery,
  type ChannelOutcome,
  type NotificationChannel,
} from "./history";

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
let pooled: {
  fingerprint: string;
  transport: Transporter;
  idleTimer?: NodeJS.Timeout;
} | null = null;

function smtpFingerprint(smtp: NotificationSettings["smtp"]) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        smtp.host,
        smtp.port,
        smtp.secure,
        smtp.username,
        smtp.password,
      ]),
    )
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
        auth: smtp.username
          ? { user: smtp.username, pass: smtp.password }
          : undefined,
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

/** Waits after the first and the second attempt; three attempts in all. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000] as const;

type Message = Pick<
  Notification,
  "title" | "message" | "severity" | "event" | "site"
>;

function enabledChannels(settings: NotificationSettings) {
  return [
    ...(settings.smtp.enabled ? (["email"] as const) : []),
    ...(settings.webhook.enabled ? (["webhook"] as const) : []),
  ] as NotificationChannel[];
}

async function sendEmail(
  settings: NotificationSettings,
  notification: Message,
  occurredAt: string,
): Promise<ChannelOutcome> {
  try {
    await smtpTransport(settings.smtp).sendMail({
      from: settings.smtp.from,
      to: settings.smtp.to,
      subject: `[Panelavo] ${notification.title}`,
      text: `${notification.message}\n\nSeverity: ${notification.severity}\nEvent: ${notification.event}${notification.site ? `\nSite: ${notification.site}` : ""}\nTime: ${occurredAt}`,
    });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : "The mail server refused the message.",
    };
  }
}

async function sendWebhook(
  settings: NotificationSettings,
  notification: Message,
  occurredAt: string,
): Promise<ChannelOutcome> {
  try {
    const response = await fetch(settings.webhook.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...notification,
        occurredAt,
        text: `${notification.title}: ${notification.message}`,
        content: `**${notification.title}**\n${notification.message}`,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok
      ? { ok: true }
      : { ok: false, error: `The webhook answered HTTP ${response.status}.` };
  } catch (error) {
    // Never echo the request error: it can contain the webhook URL, whose
    // path is often its secret.
    return {
      ok: false,
      error:
        error instanceof Error && error.name === "TimeoutError"
          ? "The webhook did not answer within 15 seconds."
          : "The webhook could not be reached.",
    };
  }
}

async function attempt(
  settings: NotificationSettings,
  notification: Message,
  occurredAt: string,
  channels: NotificationChannel[],
) {
  const results = await Promise.all(
    channels.map(
      async (channel) =>
        [
          channel,
          channel === "email"
            ? await sendEmail(settings, notification, occurredAt)
            : await sendWebhook(settings, notification, occurredAt),
        ] as const,
    ),
  );
  return Object.fromEntries(results) as Partial<
    Record<NotificationChannel, ChannelOutcome>
  >;
}

function scheduleRetry(id: string, delayMs: number) {
  const timer = setTimeout(
    () => void retryNotification(id).catch(() => undefined),
    Math.max(0, delayMs),
  );
  timer.unref?.();
}

export async function sendNotification(notification: Notification) {
  const settings = await getNotificationSettings();
  if (!settings) return { configured: false, email: null, webhook: null };
  const topic = notificationTopic(notification.event);
  if (topic && settings.mutedTopics?.includes(topic.id))
    return { configured: true, muted: true, email: null, webhook: null };
  const channels = enabledChannels(settings);
  if (!channels.length) return { configured: true, email: null, webhook: null };
  const occurredAt = new Date().toISOString();
  const outcome = await attempt(settings, notification, occurredAt, channels);
  const failed = channels.some((channel) => !outcome[channel]?.ok);
  // A test is answered on screen at once, so it is never retried.
  const retry = failed && notification.event !== "notifications.test";
  try {
    const delivery = await recordDelivery(
      {
        event: notification.event,
        title: notification.title,
        message: notification.message,
        severity: notification.severity,
        ...(notification.site ? { site: notification.site } : {}),
        occurredAt,
        ...(retry
          ? {
              retryAt: new Date(Date.now() + RETRY_DELAYS_MS[0]).toISOString(),
            }
          : {}),
      },
      outcome,
    );
    if (retry) scheduleRetry(delivery.id, RETRY_DELAYS_MS[0]);
  } catch {
    // The history is best-effort; the alert itself has been attempted.
  }
  return {
    configured: true,
    email: outcome.email ? outcome.email.ok : null,
    webhook: outcome.webhook ? outcome.webhook.ok : null,
  };
}

/**
 * Sends the failed channels of a recorded notification again, through the
 * channels as they are configured now. Automatic retries stop after the third
 * attempt; a manual retry never schedules another.
 */
export async function retryNotification(id: string, manual = false) {
  const delivery = await claimRetry(id, manual);
  if (!delivery) return null;
  const settings = await getNotificationSettings();
  const enabled = settings ? enabledChannels(settings) : [];
  const channels = (
    Object.keys(delivery.channels) as NotificationChannel[]
  ).filter(
    (channel) =>
      delivery.channels[channel]?.status === "failed" &&
      enabled.includes(channel),
  );
  if (!settings || !channels.length) return delivery;
  const outcome = await attempt(
    settings,
    delivery,
    delivery.occurredAt,
    channels,
  );
  const attempts = Math.max(
    ...channels.map((channel) => delivery.channels[channel]?.attempts ?? 0),
  );
  const delay =
    !manual && channels.some((channel) => !outcome[channel]?.ok)
      ? RETRY_DELAYS_MS[attempts]
      : undefined;
  const updated = await updateDelivery(
    id,
    outcome,
    delay ? new Date(Date.now() + delay).toISOString() : undefined,
  );
  if (delay) scheduleRetry(id, delay);
  return updated;
}

let retriesResumed = false;

/** Reschedules automatic retries that a restart interrupted. */
export async function resumeNotificationRetries() {
  if (retriesResumed) return;
  retriesResumed = true;
  for (const delivery of await pendingRetries())
    scheduleRetry(delivery.id, Date.parse(delivery.retryAt ?? "") - Date.now());
}
