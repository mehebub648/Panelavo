import { afterEach, describe, expect, it, vi } from "vitest";
import {
  signCloudInterfaceCookie,
  verifyCloudInterfaceCookie,
} from "./cloud-interface-cookie";

const secret = "a".repeat(32);

afterEach(() => vi.useRealTimers());

describe("cloud interface cookie", () => {
  it("round-trips an authentic unexpired context", async () => {
    const expiresAt = Date.now() + 60_000;
    const token = await signCloudInterfaceCookie("context-one", expiresAt, secret);

    await expect(verifyCloudInterfaceCookie(token, secret)).resolves.toEqual({
      id: "context-one",
      expiresAt,
    });
  });

  it("rejects a forged context payload", async () => {
    const token = await signCloudInterfaceCookie(
      "context-one",
      Date.now() + 60_000,
      secret,
    );
    const parts = token.split(".");
    const forgedPayload = parts[1].slice(0, -1) +
      (parts[1].endsWith("A") ? "B" : "A");

    await expect(
      verifyCloudInterfaceCookie(
        `${parts[0]}.${forgedPayload}.${parts[2]}`,
        secret,
      ),
    ).resolves.toBeNull();
  });

  it("rejects an expired authentic context", async () => {
    const now = Date.now();
    const token = await signCloudInterfaceCookie(
      "context-one",
      now + 1_000,
      secret,
    );
    vi.useFakeTimers();
    vi.setSystemTime(now + 1_001);
    await expect(verifyCloudInterfaceCookie(token, secret)).resolves.toBeNull();
  });
});
