import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reconcile: vi.fn(), notify: vi.fn() }));
vi.mock("@/server/cloudpanel/live-client", () => ({
  runDatabaseGatewayReconcile: mocks.reconcile,
}));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: mocks.notify,
}));
vi.mock("@/server/health/scheduler-progress", () => ({
  trackSchedulerCycle: (_: string, work: () => Promise<unknown>) => work(),
}));

import {
  runDatabaseGatewayScheduler,
  wakeDatabaseGatewayScheduler,
} from "./database-gateway-scheduler";

const result = (endpoints?: number) => ({
  ready: false,
  checkedAt: "",
  repaired: 0,
  degraded: 0,
  endpoints,
});

beforeEach(() => {
  vi.resetAllMocks();
  wakeDatabaseGatewayScheduler();
});

it("checks hourly instead of every five minutes while no endpoint exists", async () => {
  mocks.reconcile.mockResolvedValue(result(0));
  await runDatabaseGatewayScheduler({ scheduled: true });
  await runDatabaseGatewayScheduler({ scheduled: true });
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);

  // An endpoint change brings the next scheduled cycle back.
  wakeDatabaseGatewayScheduler();
  await runDatabaseGatewayScheduler({ scheduled: true });
  expect(mocks.reconcile).toHaveBeenCalledTimes(2);
});

it("keeps the five-minute schedule with endpoints or an older bridge", async () => {
  mocks.reconcile.mockResolvedValueOnce(result(2));
  mocks.reconcile.mockResolvedValueOnce(result(undefined));
  mocks.reconcile.mockResolvedValue(result(undefined));
  await runDatabaseGatewayScheduler({ scheduled: true });
  await runDatabaseGatewayScheduler({ scheduled: true });
  await runDatabaseGatewayScheduler({ scheduled: true });
  expect(mocks.reconcile).toHaveBeenCalledTimes(3);
});
