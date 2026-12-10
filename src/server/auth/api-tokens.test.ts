import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authenticateApiToken,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  assertDeploymentTokenActive,
} from "./api-tokens";

const live = vi.hoisted(() => ({
  user: {
    id: "owner-1",
    username: "admin",
    canCreateSites: true,
    status: true,
  },
  sites: [{ id: "site-1", domain: "site.test" }],
  beforeUser: undefined as undefined | (() => Promise<void>),
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({
    getCurrentUser: async () => {
      await live.beforeUser?.();
      return live.user;
    },
    listSites: async () => live.sites,
  }),
}));
vi.mock("@/server/auth/panel-roles", () => ({
  decorateUser: async (user: unknown) => user,
}));
describe("API tokens", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-api-tokens-"));
    process.env.PANEL_DATA_DIR = directory;
    process.env.SESSION_SECRET =
      "test-session-secret-with-at-least-32-characters";
    live.user.id = "owner-1";
    live.user.username = "admin";
    live.user.status = true;
    live.sites = [{ id: "site-1", domain: "site.test" }];
    live.beforeUser = undefined;
  });
  afterEach(async () => {
    delete process.env.PANEL_DATA_DIR;
    delete process.env.SESSION_SECRET;
    await rm(directory, { recursive: true, force: true });
  });
  it("shows the secret once and persists only public metadata", async () => {
    const created = await createApiToken("admin", "owner-1", {
      name: "CI",
      scopes: ["sites:read"],
      expiresInDays: 30,
    });
    expect(created.token).toMatch(/^pnl_/);
    await expect(listApiTokens("owner-1")).resolves.toEqual([created.record]);
    const request = new Request("https://panel.test", {
      headers: { authorization: `Bearer ${created.token}` },
    });
    await expect(
      authenticateApiToken(request, "sites:read"),
    ).resolves.toMatchObject({
      id: created.record.id,
    });
    await revokeApiToken("owner-1", created.record.id);
    await expect(listApiTokens("owner-1")).resolves.toEqual([]);
  });
  it.each(["sites:read", "sites:write"] as const)(
    "rejects a %s token when the username now belongs to a different account",
    async (scope) => {
      const { token, record } = await createApiToken("admin", "owner-1", {
        name: "CI",
        scopes: [scope],
      });
      live.user.id = "replacement-owner";
      const request = new Request("https://panel.test", {
        headers: { authorization: `Bearer ${token}` },
      });
      await expect(authenticateApiToken(request, scope)).rejects.toMatchObject({
        status: 401,
      });
      await expect(listApiTokens("replacement-owner")).resolves.toEqual([]);
      await revokeApiToken("replacement-owner", record.id);
      await expect(listApiTokens("owner-1")).resolves.toEqual([record]);
    },
  );
  it("gives a normal write token a finite default lifetime", async () => {
    const { record } = await createApiToken("admin", "owner-1", {
      name: "automation",
      scopes: ["sites:read", "sites:write"],
    });
    expect(record.expiresAt).toBeTruthy();
    const lifetime = Date.parse(record.expiresAt!) - Date.now();
    expect(lifetime).toBeGreaterThan(89 * 86_400_000);
    expect(lifetime).toBeLessThanOrEqual(90 * 86_400_000);
  });
  it("rejects legacy general tokens without a trustworthy owner ID", async () => {
    const { token } = await createApiToken("admin", "owner-1", {
      name: "legacy",
      scopes: ["sites:read"],
    });
    const path = join(directory, "api-tokens.json");
    const value = JSON.parse(await readFile(path, "utf8")) as {
      tokens: Array<{ ownerUserId?: string }>;
    };
    delete value.tokens[0].ownerUserId;
    await writeFile(path, JSON.stringify(value));
    const request = new Request("https://panel.test", {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(
      authenticateApiToken(request, "sites:read"),
    ).rejects.toMatchObject({
      status: 401,
    });
  });
  it("does not resurrect a token revoked during live authentication", async () => {
    const { token, record } = await createApiToken("admin", "owner-1", {
      name: "CI",
      scopes: ["sites:read"],
    });
    let entered!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    live.beforeUser = async () => {
      entered();
      await pending;
    };
    const authentication = authenticateApiToken(
      new Request("https://panel.test", {
        headers: { authorization: `Bearer ${token}` },
      }),
      "sites:read",
    );
    const rejected = expect(authentication).rejects.toMatchObject({
      status: 401,
    });
    await started;
    await revokeApiToken("owner-1", record.id);
    resume();
    await rejected;
    live.beforeUser = undefined;
    expect(await listApiTokens("owner-1")).toEqual([]);
  });
  it("records token use at most once a minute", async () => {
    const { token, record } = await createApiToken("admin", "owner-1", {
      name: "CI",
      scopes: ["sites:read"],
    });
    const request = () =>
      new Request("https://panel.test", {
        headers: { authorization: `Bearer ${token}` },
      });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await authenticateApiToken(request(), "sites:read");
      const firstUse = new Date().toISOString();
      vi.setSystemTime(Date.now() + 30_000);
      await authenticateApiToken(request(), "sites:read");
      expect((await listApiTokens("owner-1"))[0].lastUsedAt).toBe(firstUse);
      vi.setSystemTime(Date.now() + 31_000);
      await authenticateApiToken(request(), "sites:read");
      expect((await listApiTokens("owner-1"))[0].lastUsedAt).toBe(
        new Date().toISOString(),
      );
      await revokeApiToken("owner-1", record.id);
      await expect(
        authenticateApiToken(request(), "sites:read"),
      ).rejects.toMatchObject({ status: 401 });
    } finally {
      vi.useRealTimers();
    }
  });
  it("restricts deployment tokens to one live site and stable owner", async () => {
    const { token, record } = await createApiToken("admin", "owner-1", {
      name: "deploy",
      scopes: ["deployments:write"],
      deployment: {
        siteId: "site-1",
        domain: "site.test",
        ownerUserId: "owner-1",
      },
    });
    expect(record.expiresAt).toBeTruthy();
    const path = join(directory, "api-tokens.json");
    const value = JSON.parse(await readFile(path, "utf8")) as {
      tokens: Array<{ ownerUserId?: string }>;
    };
    delete value.tokens[0].ownerUserId;
    await writeFile(path, JSON.stringify(value));
    const request = new Request("https://panel.test", {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(
      authenticateApiToken(request, "deployments:write", "site.test"),
    ).resolves.toMatchObject({ id: record.id });
    await expect(
      authenticateApiToken(request, "deployments:write", "other.test"),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      authenticateApiToken(request, "sites:write"),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      authenticateApiToken(request, "sites:read"),
    ).rejects.toMatchObject({ status: 403 });
    live.sites = [{ id: "replacement-site", domain: "site.test" }];
    await expect(
      authenticateApiToken(request, "deployments:write", "site.test"),
    ).rejects.toMatchObject({ status: 403 });
    live.sites = [{ id: "site-1", domain: "site.test" }];
    live.user.id = "replacement-owner";
    await expect(
      authenticateApiToken(request, "deployments:write", "site.test"),
    ).rejects.toMatchObject({ status: 401 });
    live.user.id = "owner-1";
    await revokeApiToken("owner-1", record.id);
    await expect(
      assertDeploymentTokenActive(record.id, "owner-1", "site-1"),
    ).rejects.toMatchObject({ status: 403 });
  });
});
