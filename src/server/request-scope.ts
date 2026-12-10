import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request memoization for live CloudPanel identity reads.
 *
 * Every route handler runs inside `withRequestScope`, so the live user and
 * site list are fetched from the privileged broker at most once per request
 * instead of once per layer (route, service and client each re-check access).
 * Nothing is shared between requests: each request still re-reads live
 * CloudPanel authority. Entries also expire after a few seconds, because work
 * started inside a request (for example a background job) inherits its scope
 * and must keep re-checking access while it runs. Any privileged write clears
 * the scope.
 */
type Entry = { at: number; value: Promise<unknown> };

const storage = new AsyncLocalStorage<Map<string, Entry>>();

export const SCOPED_READ_MAX_AGE_MS = 5_000;

export function withRequestScope<A extends unknown[], R>(
  handler: (...args: A) => R,
): (...args: A) => R {
  return (...args: A) => storage.run(new Map(), () => handler(...args));
}

/** Runs `load` once per key within the current request scope (or always, outside one). */
export function scopedRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  const scope = storage.getStore();
  if (!scope) return load();
  const now = Date.now();
  const cached = scope.get(key);
  if (cached && now - cached.at < SCOPED_READ_MAX_AGE_MS)
    return cached.value as Promise<T>;
  const value = load();
  const entry = { at: now, value };
  scope.set(key, entry);
  // A failed read must not be reused; the next caller retries.
  value.catch(() => {
    if (scope.get(key) === entry) scope.delete(key);
  });
  return value;
}

/** Forgets every memoized read in the current request scope. */
export function clearScopedReads() {
  storage.getStore()?.clear();
}
