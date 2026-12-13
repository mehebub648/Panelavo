import { describe, expect, it } from "vitest";
import { localServerFacts } from "./local-server-facts";

describe("local server facts", () => {
  it("reads the host's hardware and OS without the bridge", async () => {
    const facts = await localServerFacts();
    expect(facts.hostname).toBeTruthy();
    expect(facts.cpuCores).toBeGreaterThan(0);
    expect(facts.memoryTotalBytes).toBeGreaterThan(0);
    expect(facts.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(facts).not.toHaveProperty("software");
  });
});
