/**
 * Countdown to the date this server's hosting runs out, set by a Super Admin
 * and moved on renewal. Plain data, shared by the server and the browser.
 */
export const EXPIRY_WARNING_DAYS = 60;
export const EXPIRY_CRITICAL_DAYS = 14;
const DAY_MS = 86_400_000;

export type ServerExpiryLevel = "ok" | "warning" | "critical" | "expired";

export type ServerExpiry = {
  /** YYYY-MM-DD, the last day the server is paid for. */
  date: string;
  /** Whole days from today (UTC) to that date; negative once it has passed. */
  days: number;
  level: ServerExpiryLevel;
};

export function isExpiryDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function serverExpiry(
  date: string | undefined,
  now: number,
): ServerExpiry | null {
  if (!date || !isExpiryDate(date)) return null;
  const today = new Date(now);
  const start = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - start) / DAY_MS);
  const level: ServerExpiryLevel =
    days < 0
      ? "expired"
      : days <= EXPIRY_CRITICAL_DAYS
        ? "critical"
        : days <= EXPIRY_WARNING_DAYS
          ? "warning"
          : "ok";
  return { date, days, level };
}

export function describeServerExpiry({ days }: ServerExpiry) {
  if (days < 0) return `Expired ${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "Expires today";
  return `${days} day${days === 1 ? "" : "s"} left`;
}
