import { describe, expect, it } from "vitest";
import { POST } from "./route";

describe("fleet enrollment", () => {
  it("refuses new Nodes", async () => {
    const response = await POST();
    expect(response.status).toBe(410);
    expect((await response.json()).success).toBe(false);
  });
});
