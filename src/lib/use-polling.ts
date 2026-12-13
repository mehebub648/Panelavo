"use client";

import { useEffect, useRef } from "react";

export type PollingOptions = {
  /** Delay before the first poll and between early polls. */
  intervalMs: number;
  /** Upper bound for the delay once backoff has stretched it. */
  maxIntervalMs?: number;
  /** Factor applied to the delay after each poll (1 keeps it fixed). */
  backoff?: number;
};

/**
 * Calls `poll` repeatedly while `enabled`. Each call finishes before the next
 * is scheduled (no overlapping requests), polling pauses while the tab is
 * hidden and runs once as soon as it is visible again, and the delay grows by
 * `backoff` up to `maxIntervalMs`. Re-enabling starts again at `intervalMs`,
 * and so does a poll that returns `true` (it saw activity worth watching closely).
 */
export function usePolling(
  poll: () => unknown | Promise<unknown>,
  enabled: boolean,
  { intervalMs, maxIntervalMs = intervalMs, backoff = 1 }: PollingOptions,
) {
  const latest = useRef(poll);
  useEffect(() => {
    latest.current = poll;
  });

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = intervalMs;

    const schedule = () => {
      if (stopped || document.hidden) return;
      timer = setTimeout(() => void tick(), delay);
      delay = Math.min(maxIntervalMs, delay * backoff);
    };
    const tick = async () => {
      timer = undefined;
      if (stopped || running) return;
      running = true;
      try {
        if ((await latest.current()) === true) delay = intervalMs;
      } catch {
        // The poll function owns error reporting; keep polling.
      } finally {
        running = false;
      }
      schedule();
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(timer);
        timer = undefined;
      } else if (!timer && !running) void tick();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, intervalMs, maxIntervalMs, backoff]);
}
