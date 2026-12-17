import { describe, expect, it } from "vitest";
import { evaluateMetric } from "./resource-alerts";

describe("resource alert debounce", () => {
  it("alerts and recovers only after consecutive samples", () => {
    let state = { breaches: 0, recoveries: 0, active: false };
    for (let index = 0; index < 2; index++) { const result = evaluateMetric(state, 95, 90, 3); state = result.state; expect(result.event).toBeUndefined(); }
    let result = evaluateMetric(state, 95, 90, 3); state = result.state; expect(result.event).toBe("alert");
    for (let index = 0; index < 2; index++) { result = evaluateMetric(state, 40, 90, 3); state = result.state; expect(result.event).toBeUndefined(); }
    expect(evaluateMetric(state, 40, 90, 3).event).toBe("recovery");
  });
});

describe("resource alert ticks", () => {
  it("writes monitoring.json only when a metric changes and alerts once", async () => {
    const { mkdtemp, rm, stat } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { vi } = await import("vitest");
    const directory = await mkdtemp(join(tmpdir(), "panelavo-monitoring-"));
    process.env.PANEL_DATA_DIR = directory;
    const sent: string[] = [];
    vi.resetModules();
    vi.doMock("@/server/notifications/send", () => ({ sendNotification: async (n: { event: string }) => { sent.push(n.event); } }));
    try {
      const { evaluateResourceAlerts } = await import("./resource-alerts");
      const file = join(directory, "monitoring.json");
      const mtime = async () => (await stat(file)).mtimeMs;
      const calm = { t: 0, cpu: 10, mem: 10, disk: 10 };
      for (let index = 0; index < 3; index++) await evaluateResourceAlerts(calm);
      const settled = await mtime();
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (let index = 0; index < 5; index++) await evaluateResourceAlerts(calm);
      expect(await mtime()).toBe(settled);
      for (let index = 0; index < 4; index++) await evaluateResourceAlerts({ ...calm, cpu: 99 });
      expect(await mtime()).toBeGreaterThan(settled);
      expect(sent).toEqual(["resources.cpu.alert"]);
      for (let index = 0; index < 3; index++) await evaluateResourceAlerts({ ...calm, steal: 25 });
      expect(sent).toEqual(["resources.cpu.alert", "resources.cpu.recovery", "resources.steal.alert"]);
    } finally {
      vi.doUnmock("@/server/notifications/send");
      delete process.env.PANEL_DATA_DIR;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
