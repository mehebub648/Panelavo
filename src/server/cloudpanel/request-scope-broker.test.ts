import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A fake privileged broker that answers each request from its stdin JSON and
// records the action, so tests can count real broker process launches.
const mocks = vi.hoisted(() => ({
  actions: [] as string[],
  inputs: [] as Record<string, unknown>[],
  dropSection: undefined as string | undefined,
  refuseUser: undefined as string | undefined,
}));

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(child, { stdout, stderr, stdin, pid: 1, exitCode: null, signalCode: null, kill: () => true });
    let body = "";
    stdin.on("data", (chunk: Buffer) => (body += chunk.toString()));
    stdin.on("end", () => {
      const input = JSON.parse(body) as { action: string; protocolVersion: number; sections?: string[] };
      mocks.actions.push(input.action);
      mocks.inputs.push(input);
      const user = { id: 7, username: "owner", canCreateSites: true };
      const reply =
        input.action === "broker-health"
          ? { ok: true, data: { protocolVersion: input.protocolVersion, privileged: true, cloudPanelAvailable: true, directClpctlDenied: true } }
          : input.action === "user"
            ? mocks.refuseUser
              ? { ok: false, code: mocks.refuseUser }
              : { ok: true, user }
            : input.action === "sites"
              ? { ok: true, sites: [{ domain: "site.test" }] }
              : input.sections
                ? {
                    ok: true,
                    data: Object.fromEntries(
                      input.sections
                        .filter((section) => section !== mocks.dropSection)
                        .map((section) => [section, { section }]),
                    ),
                  }
                : { ok: true, data: { action: input.action } };
      setImmediate(() => {
        stdout.end(JSON.stringify(reply));
        stderr.end();
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
    });
    return child;
  }),
}));

vi.mock("@/server/auth/panel-roles", () => ({
  isPanelAdmin: vi.fn(async () => false),
  decorateUser: vi.fn(async (user: unknown) => user),
}));

import { LiveCloudPanelClient } from "./live-client";
import { SCOPED_READ_MAX_AGE_MS, withRequestScope } from "@/server/request-scope";

const session = { cookies: {}, cliAuthenticated: true, usernameHint: "owner" };
let directory = "";

describe("request-scoped identity reads through the live client", () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-scope-"));
    process.env.PANEL_DATA_DIR = directory;
    // Warm the module-level broker health check so counts below are per call.
    await new LiveCloudPanelClient().getSiteSection(session, "site.test", "logs");
  });
  afterAll(async () => {
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });
  beforeEach(() => {
    mocks.actions.length = 0;
    mocks.inputs.length = 0;
    mocks.dropSection = undefined;
    mocks.refuseUser = undefined;
  });

  it.each([
    ["INVALID_CREDENTIALS", "SESSION_EXPIRED", 401],
    ["BROKER_PROTOCOL_MISMATCH", "CLOUDPANEL_UNAVAILABLE", 503],
    ["BRIDGE_FAILED", "CLOUDPANEL_UNAVAILABLE", 503],
  ])(
    "reads the account refusal %s as %s",
    async (refusal, code, status) => {
      mocks.refuseUser = refusal;
      await expect(
        new LiveCloudPanelClient().getCurrentUser(session),
      ).rejects.toMatchObject({ code, status });
    },
  );

  it("reads several sections with one broker launch", async () => {
    const data = await new LiveCloudPanelClient().getSiteSections(
      session,
      "site.test",
      ["security", "users"],
    );
    expect(data).toEqual({
      security: { section: "security" },
      users: { section: "users" },
    });
    expect(mocks.actions).toEqual(["site-section"]);
    expect(mocks.inputs[0]).toMatchObject({
      domain: "site.test",
      sections: ["security", "users"],
    });
    expect(mocks.inputs[0]).not.toHaveProperty("section");
  });

  it("rejects a batch the broker answered only in part", async () => {
    mocks.dropSection = "users";
    await expect(
      new LiveCloudPanelClient().getSiteSections(session, "site.test", [
        "security",
        "users",
      ]),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("refuses empty, oversized or duplicate batches without launching the broker", async () => {
    const client = new LiveCloudPanelClient();
    for (const sections of [[], ["a", "b", "c", "d", "e"], ["git", "git"]])
      await expect(
        client.getSiteSections(session, "site.test", sections),
      ).rejects.toMatchObject({ status: 400 });
    expect(mocks.actions).toEqual([]);
  });

  // The shape of one section mutation: the route checks the user, the service
  // checks site access, then the client re-checks both before writing.
  async function sectionMutation() {
    const client = new LiveCloudPanelClient();
    await client.getCurrentUser(session);
    await client.listSites(session);
    await client.listSites(session);
    await client.manageSiteSection(session, "site.test", "cron-jobs", { action: "add" });
  }

  it("launches each identity read once per request instead of once per layer", async () => {
    await withRequestScope(sectionMutation)();
    expect(mocks.actions).toEqual(["user", "sites", "manage-section"]);
  });

  it("keeps today's behaviour outside a request scope", async () => {
    await sectionMutation();
    expect(mocks.actions.filter((action) => action === "user")).toHaveLength(2);
    expect(mocks.actions.filter((action) => action === "sites")).toHaveLength(2);
  });

  it("never shares reads between requests", async () => {
    const read = withRequestScope(() => new LiveCloudPanelClient().listSites(session));
    await read();
    await read();
    expect(mocks.actions).toEqual(["sites", "sites"]);
  });

  it("re-reads identity after a privileged write in the same request", async () => {
    await withRequestScope(async () => {
      const client = new LiveCloudPanelClient();
      await client.listSites(session);
      await client.manageSiteSection(session, "site.test", "cron-jobs", { action: "add" });
      await client.listSites(session);
    })();
    expect(mocks.actions).toEqual(["sites", "user", "manage-section", "sites"]);
  });

  it("re-reads identity once a scoped entry is older than its maximum age", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await withRequestScope(async () => {
        const client = new LiveCloudPanelClient();
        await client.listSites(session);
        vi.setSystemTime(Date.now() + SCOPED_READ_MAX_AGE_MS + 1);
        await client.listSites(session);
      })();
    } finally {
      vi.useRealTimers();
    }
    expect(mocks.actions).toEqual(["sites", "sites"]);
  });
});
