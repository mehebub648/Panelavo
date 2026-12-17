import { deliverWaitingReports } from "@/server/feedback/report";
import { reportRegistration } from "./client";

const CHECK_INTERVAL_MS = 60 * 60_000;
type State = { timer?: NodeJS.Timeout; running: boolean };
const globals = globalThis as typeof globalThis & { __panelRegistrationScheduler?: State };
const state = (globals.__panelRegistrationScheduler ??= { running: false });

export async function runRegistrationScheduler() {
  if (state.running) return;
  state.running = true;
  try {
    await reportRegistration();
    await deliverWaitingReports();
  } finally {
    state.running = false;
  }
}

export function ensureRegistrationScheduler() {
  if (state.timer) return;
  state.timer = setInterval(
    () => void runRegistrationScheduler().catch(() => undefined),
    CHECK_INTERVAL_MS,
  );
  state.timer.unref?.();
  void runRegistrationScheduler().catch(() => undefined);
}
