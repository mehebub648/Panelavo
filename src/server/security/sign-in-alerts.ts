import { sendNotification } from "@/server/notifications/send";

/** One alert per address and stage for this long. */
export const SIGN_IN_ALERT_WINDOW_MS = 15 * 60_000;
/** A wide attack from many addresses sends at most this many per window. */
export const MAX_SIGN_IN_ALERTS = 10;

const alerted = new Map<string, number>();

const STAGES = {
  password: { what: "Sign-in", limit: "10 tries in 15 minutes" },
  passkey: { what: "Passkey sign-in", limit: "10 tries in 15 minutes" },
  "two-factor": { what: "Two-factor code", limit: "8 tries in 10 minutes" },
} as const;

/**
 * Reports that the sign-in rate limit refused an address. Called on every
 * refused attempt; sends at most one alert per address and stage per window.
 */
export function reportBlockedSignIn(
  address: string,
  stage: keyof typeof STAGES,
) {
  const now = Date.now();
  for (const [key, until] of alerted) if (until <= now) alerted.delete(key);
  const key = `${stage}:${address}`;
  if (alerted.has(key) || alerted.size >= MAX_SIGN_IN_ALERTS) return;
  alerted.set(key, now + SIGN_IN_ALERT_WINDOW_MS);
  const source = address === "local" ? "an unknown address" : address;
  void sendNotification({
    title: `${STAGES[stage].what} attempts blocked`,
    message: `${STAGES[stage].what} attempts from ${source} were blocked after ${STAGES[stage].limit}. If this was not you or a colleague, someone may be guessing.`,
    severity: "warning",
    event: `security.sign-in.${stage}-blocked`,
  }).catch(() => undefined);
}

export function clearSignInAlertsForTests() {
  alerted.clear();
}
