import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  disconnectRegistration,
  enableRegistration,
  getRegistration,
  reportRegistration,
} from "./client";
import {
  getOrCreateInstallationId,
  resetRegistrationQueueForTests,
} from "./store";

const network = vi.hoisted(() => ({ getServerPublicIp: vi.fn() }));
vi.mock("@/server/network/server-ip", () => ({
  getServerPublicIp: network.getServerPublicIp,
}));

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "panelavo-registration-"));
  process.env.PANEL_DATA_DIR = directory;
  network.getServerPublicIp.mockResolvedValue("1.1.1.1");
  resetRegistrationQueueForTests();
});

afterEach(async () => {
  delete process.env.PANEL_DATA_DIR;
  await rm(directory, { recursive: true, force: true });
});

describe("installation registration", () => {
  it("does not make a network request while registration is off", async () => {
    const fetcher = vi.fn();
    await reportRegistration(fetcher as unknown as typeof fetch);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await getRegistration()).toEqual({ enabled: false, status: "off" });
  });

  it("creates one stable server identity while reporting remains off", async () => {
    const first = await getOrCreateInstallationId();
    expect(await getOrCreateInstallationId()).toBe(first);
    const stored = JSON.parse(
      await readFile(join(directory, "installation-registration.json"), "utf8"),
    );
    expect(stored).toEqual({ enabled: false, installationId: first });
    expect(stored).not.toHaveProperty("token");
  });

  it("sends only the fixed registration fields and never exposes its token", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const result = await enableRegistration(
      { code: "ABCD-EFGH-JKLM", label: "Acme production" },
      fetcher as unknown as typeof fetch,
    );
    expect(result.status).toBe("connected");
    expect(result).not.toHaveProperty("token");
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://panelavo.cloud/api/v1/installations/register");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init.body));
    expect(Object.keys(body).sort()).toEqual([
      "code",
      "installationId",
      "serverIp",
      "token",
      "version",
    ]);
    expect(body).not.toHaveProperty("label");
    expect(body.serverIp).toBe("1.1.1.1");
    expect(body.installationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("persists one identity for an uncertain registration retry", async () => {
    const failing = vi.fn().mockRejectedValue(new Error("network timeout"));
    const first = await enableRegistration(
      { code: "ABCD-EFGH-JKLM", label: "" },
      failing as unknown as typeof fetch,
    );
    const succeeding = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await reportRegistration(succeeding as unknown as typeof fetch);
    const body = JSON.parse(String(succeeding.mock.calls[0][1].body));
    expect(body.installationId).toBe(first.installationId);
  });

  it("disconnects remotely once and then prevents future reports", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await enableRegistration(
      { code: "ABCD-EFGH-JKLM", label: "" },
      fetcher as unknown as typeof fetch,
    );
    fetcher.mockClear();
    await disconnectRegistration(false, fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toMatch(/\/disconnect$/);
    fetcher.mockClear();
    await reportRegistration(fetcher as unknown as typeof fetch);
    expect(fetcher).not.toHaveBeenCalled();
    const stored = JSON.parse(
      await readFile(join(directory, "installation-registration.json"), "utf8"),
    );
    expect(stored).toEqual({
      enabled: false,
      installationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it("keeps private credentials for a manual erase retry while reporting stays off", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await enableRegistration(
      { code: "ABCD-EFGH-JKLM", label: "" },
      fetcher as unknown as typeof fetch,
    );
    const failing = vi.fn().mockRejectedValue(new Error("cloud unavailable"));
    const pending = await disconnectRegistration(true, failing as unknown as typeof fetch);
    expect(pending).toMatchObject({
      enabled: false,
      status: "cleanup-pending",
      pendingCleanup: "erase",
    });
    failing.mockClear();
    await reportRegistration(failing as unknown as typeof fetch);
    expect(failing).not.toHaveBeenCalled();
    const retry = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    expect(
      await disconnectRegistration(true, retry as unknown as typeof fetch),
    ).toMatchObject({ enabled: false, status: "off" });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("does not report after the registry rejects a registration code", async () => {
    const rejected = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    const state = await enableRegistration(
      { code: "ABCD-EFGH-JKLM", label: "" },
      rejected as unknown as typeof fetch,
    );
    expect(state.status).toBe("needs-code");
    rejected.mockClear();
    await reportRegistration(rejected as unknown as typeof fetch);
    expect(rejected).not.toHaveBeenCalled();
  });

  it("retains the same pending registration for retry after a server error", async () => {
    const unavailable = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    const first = await enableRegistration(
      { code: "ABCD-EFGH-JKLM", label: "" },
      unavailable as unknown as typeof fetch,
    );
    unavailable.mockClear();
    await reportRegistration(unavailable as unknown as typeof fetch);
    expect(unavailable).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(unavailable.mock.calls[0][1].body));
    expect(body.installationId).toBe(first.installationId);
    expect(body.code).toBe("ABCD-EFGH-JKLM");
  });

  it("fails closed when persisted reporting credentials are malformed", async () => {
    await writeFile(
      join(directory, "installation-registration.json"),
      JSON.stringify({ enabled: true, installationId: "not-a-uuid", token: "short" }),
    );
    expect(await getRegistration()).toEqual({ enabled: false, status: "off" });
  });

  it("reports a version change immediately without waiting for the daily interval", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await enableRegistration(
      { code: "ABCD-EFGH-JKLM" },
      fetcher as unknown as typeof fetch,
    );
    const path = join(directory, "installation-registration.json");
    const state = JSON.parse(await readFile(path, "utf8"));
    state.lastSuccessfulVersion = "0.0.0";
    await writeFile(path, JSON.stringify(state));
    fetcher.mockClear();
    await reportRegistration(fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetcher.mock.calls[0][1].body));
    expect(Object.keys(body).sort()).toEqual(["serverIp", "version"]);
    expect(body.serverIp).toBe("1.1.1.1");
    expect(body.version).not.toBe("0.0.0");
  });

  it("rejects non-public server addresses without contacting the registry", async () => {
    network.getServerPublicIp.mockResolvedValue("192.168.1.10");
    const fetcher = vi.fn();
    const result = await enableRegistration(
      { code: "ABCD-EFGH-JKLM" },
      fetcher as unknown as typeof fetch,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.error).toContain("public IP address is unavailable");
  });
});
