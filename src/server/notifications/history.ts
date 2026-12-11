import { randomUUID } from "node:crypto";
import { jsonStore } from "@/server/storage/json-store";

export type NotificationChannel = "email" | "webhook";

export type ChannelDelivery = {
  status: "sent" | "failed";
  attempts: number;
  at: string;
  error?: string;
};

export type NotificationDelivery = {
  id: string;
  event: string;
  title: string;
  message: string;
  severity: "info" | "warning" | "critical" | "recovery";
  site?: string;
  occurredAt: string;
  channels: Partial<Record<NotificationChannel, ChannelDelivery>>;
  /** When the next automatic retry of the failed channels is due. */
  retryAt?: string;
};

export type ChannelOutcome = { ok: boolean; error?: string };

/** The history keeps this many of the newest deliveries. */
export const MAX_DELIVERIES = 100;
/** An automatic retry may start this much before its due time. */
const RETRY_EARLY_MS = 5_000;

type State = { deliveries: NotificationDelivery[] };

const store = jsonStore<State>(
  "notification-deliveries.json",
  () => ({ deliveries: [] }),
  (value) => ({
    deliveries: Array.isArray((value as Partial<State> | null)?.deliveries)
      ? (value as State).deliveries
      : [],
  }),
);

function applyOutcome(
  delivery: NotificationDelivery,
  outcome: Partial<Record<NotificationChannel, ChannelOutcome>>,
  at: string,
) {
  for (const [channel, result] of Object.entries(outcome) as [
    NotificationChannel,
    ChannelOutcome,
  ][]) {
    delivery.channels[channel] = {
      status: result.ok ? "sent" : "failed",
      attempts: (delivery.channels[channel]?.attempts ?? 0) + 1,
      at,
      ...(result.error ? { error: result.error.slice(0, 300) } : {}),
    };
  }
}

/** Newest first. */
export async function listDeliveries(limit = 50) {
  return (await store.load()).deliveries.slice(0, limit);
}

export async function recordDelivery(
  input: Omit<NotificationDelivery, "id" | "channels">,
  outcome: Partial<Record<NotificationChannel, ChannelOutcome>>,
) {
  const delivery: NotificationDelivery = {
    id: randomUUID(),
    ...input,
    channels: {},
  };
  applyOutcome(delivery, outcome, new Date().toISOString());
  await store.mutate((state) => {
    state.deliveries = [delivery, ...state.deliveries].slice(0, MAX_DELIVERIES);
  });
  return delivery;
}

/**
 * Takes a delivery for a retry, so only one caller sends it again. An
 * automatic retry needs its due time to have come; a manual one needs a
 * failed channel. Returns null when there is nothing to retry.
 */
export async function claimRetry(id: string, manual: boolean) {
  return store.mutate((state) => {
    const delivery = state.deliveries.find((item) => item.id === id);
    if (!delivery) return null;
    const failed = Object.values(delivery.channels).some(
      (channel) => channel?.status === "failed",
    );
    const due =
      delivery.retryAt !== undefined &&
      Date.parse(delivery.retryAt) <= Date.now() + RETRY_EARLY_MS;
    if (!failed || (!manual && !due)) return null;
    delete delivery.retryAt;
    return structuredClone(delivery);
  });
}

export async function updateDelivery(
  id: string,
  outcome: Partial<Record<NotificationChannel, ChannelOutcome>>,
  retryAt?: string,
) {
  return store.mutate((state) => {
    const delivery = state.deliveries.find((item) => item.id === id);
    if (!delivery) return null;
    applyOutcome(delivery, outcome, new Date().toISOString());
    if (retryAt) delivery.retryAt = retryAt;
    else delete delivery.retryAt;
    return structuredClone(delivery);
  });
}

/** Deliveries waiting for an automatic retry, for rescheduling after a restart. */
export async function pendingRetries() {
  return (await store.load()).deliveries.filter(
    (delivery) => delivery.retryAt !== undefined,
  );
}
