import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_DELIVERIES,
  claimRetry,
  listDeliveries,
  pendingRetries,
  recordDelivery,
  updateDelivery,
} from "./history";

const message = {
  event: "uptime.down",
  title: "site.test is down",
  message: "The HTTPS check failed.",
  severity: "critical" as const,
  site: "site.test",
  occurredAt: "2026-12-11T00:00:00.000Z",
};

describe("notification history", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-notification-history-"));
    process.env.PANEL_DATA_DIR = directory;
  });
  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });

  it("keeps the newest deliveries first, up to the limit", async () => {
    for (let index = 0; index < MAX_DELIVERIES + 2; index++)
      await recordDelivery(
        { ...message, title: `alert ${index}` },
        { email: { ok: true } },
      );
    const deliveries = await listDeliveries(MAX_DELIVERIES + 10);
    expect(deliveries).toHaveLength(MAX_DELIVERIES);
    expect(deliveries[0].title).toBe(`alert ${MAX_DELIVERIES + 1}`);
    expect(deliveries[0].channels.email).toMatchObject({
      status: "sent",
      attempts: 1,
    });
  });

  it("lets one caller claim a due retry and counts each attempt", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const delivery = await recordDelivery(
      { ...message, retryAt: future },
      { email: { ok: false, error: "Invalid login" }, webhook: { ok: true } },
    );
    expect(await pendingRetries()).toHaveLength(1);
    // Not due yet: an automatic retry waits, a manual one may go now.
    expect(await claimRetry(delivery.id, false)).toBeNull();
    const claimed = await claimRetry(delivery.id, true);
    expect(claimed?.channels.email).toMatchObject({
      status: "failed",
      error: "Invalid login",
    });
    expect(await pendingRetries()).toHaveLength(0);

    const updated = await updateDelivery(delivery.id, {
      email: { ok: false, error: "Still refused" },
    });
    expect(updated?.channels.email).toMatchObject({
      status: "failed",
      attempts: 2,
      error: "Still refused",
    });
    expect(updated?.channels.webhook).toMatchObject({ attempts: 1 });

    const due = new Date(Date.now() - 1_000).toISOString();
    await updateDelivery(delivery.id, { email: { ok: false } }, due);
    expect(await claimRetry(delivery.id, false)).not.toBeNull();
    // The claim cleared the due time, so a second timer finds nothing.
    expect(await claimRetry(delivery.id, false)).toBeNull();

    const sent = await updateDelivery(delivery.id, { email: { ok: true } });
    expect(sent?.channels.email).toMatchObject({ status: "sent", attempts: 4 });
    expect(sent?.channels.email?.error).toBeUndefined();
    expect(await claimRetry(delivery.id, true)).toBeNull();
  });
});
