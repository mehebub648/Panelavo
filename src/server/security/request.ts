import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { AppError } from "@/server/cloudpanel/errors";

function isLoopbackHost(host: string | null) {
  const name = host?.split(":")[0]?.toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

export function assertSecureAuthenticationRequest(request: NextRequest) {
  if (process.env.NODE_ENV !== "production") return;
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();
  if (forwardedProto === "https" || isLoopbackHost(request.headers.get("host")))
    return;
  throw new AppError(
    "FORBIDDEN",
    "Sign-in is available only over HTTPS.",
    403,
  );
}

export function assertWriteRequest(request: NextRequest) {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new AppError("INVALID_REQUEST", "Requests must use JSON.", 415);
  }
  const site = request.headers.get("sec-fetch-site");
  if (site && !["same-origin", "none"].includes(site))
    throw new AppError(
      "FORBIDDEN",
      "Cross-origin requests are not allowed.",
      403,
    );
  // Compare Origin with the real HTTP Host. Nginx preserves this value, while
  // X-Forwarded-Host is deliberately ignored so a direct or misconfigured
  // upstream cannot choose both sides of the CSRF comparison.
  const origin = request.headers.get("origin");
  if (origin) {
    const host = request.headers.get("host")?.trim();
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw new AppError("FORBIDDEN", "Cross-origin requests are not allowed.", 403);
    }
    if (host && originHost !== host)
      throw new AppError(
        "FORBIDDEN",
        "Cross-origin requests are not allowed.",
        403,
      );
  }
}

type Entry = { count: number; reset: number };
const globalRateStore = globalThis as typeof globalThis & {
  __panelRateLimits?: Map<string, Entry>;
  __panelRateSweep?: number;
  __panelRateLimitsLoaded?: boolean;
  __panelRatePersistTimer?: NodeJS.Timeout;
  __panelRatePersisting?: Promise<void>;
};
const store = (globalRateStore.__panelRateLimits ??= new Map());
const rateDataDir = () =>
  process.env.PANEL_DATA_DIR || join(process.cwd(), ".data");
const rateFile = () => join(rateDataDir(), "rate-limits.json");

function ensureRateStoreLoaded(now: number) {
  if (globalRateStore.__panelRateLimitsLoaded) return;
  globalRateStore.__panelRateLimitsLoaded = true;
  try {
    const parsed = JSON.parse(readFileSync(rateFile(), "utf8")) as Record<
      string,
      Entry
    >;
    for (const [key, entry] of Object.entries(parsed)) {
      if (
        key.length <= 256 &&
        Number.isInteger(entry?.count) &&
        entry.count > 0 &&
        Number.isFinite(entry.reset) &&
        entry.reset > now
      ) {
        store.set(key, entry);
      }
    }
  } catch {
    // Missing or invalid state starts empty. A successful mutation rewrites a
    // validated store, so a malformed file cannot disable request handling.
  }
}

// Counters survive restarts, but writing the whole map synchronously on every
// throttled request blocked the event loop. Changes are now flushed
// asynchronously at most once per second, so a crash loses at most about one
// second of counts.
const RATE_PERSIST_DELAY_MS = 1_000;
const MAX_RATE_KEYS = 50_000;

async function writeRateStore() {
  try {
    await mkdir(rateDataDir(), { recursive: true, mode: 0o700 });
    const temporary = `${rateFile()}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(Object.fromEntries(store)), {
      mode: 0o600,
    });
    await rename(temporary, rateFile());
  } catch (error) {
    console.error("Panelavo could not persist request throttling state.", error);
  }
}

/** Writes pending throttling state now (shutdown paths and tests). */
export async function flushRateLimitStore() {
  clearTimeout(globalRateStore.__panelRatePersistTimer);
  globalRateStore.__panelRatePersistTimer = undefined;
  await globalRateStore.__panelRatePersisting;
  const writing = writeRateStore();
  globalRateStore.__panelRatePersisting = writing;
  await writing;
}

function persistRateStore() {
  if (globalRateStore.__panelRatePersistTimer) return;
  const timer = setTimeout(() => {
    globalRateStore.__panelRatePersistTimer = undefined;
    void flushRateLimitStore();
  }, RATE_PERSIST_DELAY_MS);
  timer.unref?.();
  globalRateStore.__panelRatePersistTimer = timer;
}

// Keys are derived from attacker-controlled input (e.g. the X-Forwarded-For
// header on unauthenticated login attempts), so the map must evict expired
// entries — otherwise a flood of unique keys grows it without bound (OOM).
function sweep(now: number, force = false) {
  if (!force && now - (globalRateStore.__panelRateSweep ?? 0) < 60_000) return;
  globalRateStore.__panelRateSweep = now;
  for (const [key, entry] of store) {
    if (entry.reset < now) store.delete(key);
  }
  if (store.size <= MAX_RATE_KEYS) return;
  // Still over the cap after removing expired keys: drop the entries that
  // would expire soonest, keeping the newest windows.
  const excess = [...store.entries()]
    .sort((a, b) => a[1].reset - b[1].reset)
    .slice(0, store.size - MAX_RATE_KEYS);
  for (const [key] of excess) store.delete(key);
}

export function rateLimit(key: string, limit: number, windowMs: number) {
  const now = Date.now();
  ensureRateStoreLoaded(now);
  sweep(now);
  const entry = store.get(key);
  if (!entry || entry.reset < now) {
    store.set(key, { count: 1, reset: now + windowMs });
    if (store.size > MAX_RATE_KEYS) sweep(now, true);
    persistRateStore();
    return;
  }
  if (entry.count >= limit)
    throw new AppError(
      "INVALID_REQUEST",
      "Too many attempts. Please wait and try again.",
      429,
    );
  entry.count += 1;
  persistRateStore();
}

export function clientKey(request: NextRequest) {
  // The production listener is loopback-only and receives this header from
  // Nginx. Prefer X-Real-IP because the proxy overwrites it instead of
  // extending an attacker-provided forwarding chain.
  const address = request.headers.get("x-real-ip")?.trim() ?? "";
  return isIP(address) ? address : "local";
}

export function clearRateLimitStoreForTests() {
  clearTimeout(globalRateStore.__panelRatePersistTimer);
  globalRateStore.__panelRatePersistTimer = undefined;
  store.clear();
  globalRateStore.__panelRateLimitsLoaded = false;
  globalRateStore.__panelRateSweep = 0;
}
