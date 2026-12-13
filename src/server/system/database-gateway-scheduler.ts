import { runDatabaseGatewayReconcile } from "@/server/cloudpanel/live-client";
import { sendNotification } from "@/server/notifications/send";
import { trackSchedulerCycle } from "@/server/health/scheduler-progress";

const INTERVAL_MS = 5 * 60_000;
// With no public endpoints there is nothing to reconcile: creating one
// configures it at once, so an hourly check is enough until one exists.
const EMPTY_INTERVAL_MS = 60 * 60_000;
type State = {
  timer?: NodeJS.Timeout;
  running: boolean;
  lastAlert?: number;
  empty?: boolean;
  lastRun?: number;
};
const globals = globalThis as typeof globalThis & {
  __panelDatabaseGatewayScheduler?: State;
};
const state = (globals.__panelDatabaseGatewayScheduler ??= { running: false });

/** Run the next cycle on the five-minute schedule (an endpoint changed). */
export function wakeDatabaseGatewayScheduler() {
  state.empty = false;
}

export async function runDatabaseGatewayScheduler(
  options: { scheduled?: boolean } = {},
) {
  if (state.running) return;
  if (
    options.scheduled &&
    state.empty &&
    state.lastRun &&
    Date.now() - state.lastRun < EMPTY_INTERVAL_MS - 30_000
  )
    return;
  state.running = true;
  try {
    await trackSchedulerCycle("database-gateway", async () => {
      state.lastRun = Date.now();
      const result = await runDatabaseGatewayReconcile();
      state.empty = result.endpoints === 0;
      if (
        // A server without the gateway reports ready: false with nothing
        // fail-closed; only real fail-closed endpoints affect websites.
        result.degraded > 0 &&
        (!state.lastAlert || Date.now() - state.lastAlert > 6 * 60 * 60_000)
      ) {
        state.lastAlert = Date.now();
        await sendNotification({
          title: "Database gateway needs attention",
          message: `${result.degraded} endpoint${result.degraded === 1 ? " is" : "s are"} fail-closed because gateway reconciliation did not complete.`,
          severity: "critical",
          event: "database-gateway.degraded",
        });
      }
    });
  } finally {
    state.running = false;
  }
}

export function ensureDatabaseGatewayScheduler() {
  if (state.timer) return;
  state.timer = setInterval(
    () =>
      void runDatabaseGatewayScheduler({ scheduled: true }).catch(
        () => undefined,
      ),
    INTERVAL_MS,
  );
  state.timer.unref?.();
  void runDatabaseGatewayScheduler().catch(() => undefined);
}
