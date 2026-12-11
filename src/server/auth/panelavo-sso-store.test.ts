import { beforeEach, expect, it, vi } from "vitest";

const memory = vi.hoisted(() => ({
  value: { links: [], transactions: [] } as {
    links: unknown[];
    transactions: unknown[];
  },
}));

vi.mock("@/server/storage/encrypted-json-store", () => {
  // Serialized like the real store, so concurrency tests stay meaningful.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    encryptedJsonStore: () => ({
      load: async () => structuredClone(memory.value),
      save: async (value: typeof memory.value) => {
        memory.value = structuredClone(value);
      },
      mutate: <R,>(change: (value: typeof memory.value) => R | Promise<R>) => {
        const run = queue.then(async () => {
          const value = structuredClone(memory.value);
          const result = await change(value);
          memory.value = structuredClone(value);
          return result;
        });
        queue = run.catch(() => undefined);
        return run;
      },
    }),
  };
});

import {
  consumePanelavoSsoTransaction,
  listPanelavoSsoLinks,
  rebindPanelavoSsoLinkCredential,
  savePanelavoServerListCredential,
  savePanelavoSsoLink,
  savePanelavoSsoTransaction,
} from "./panelavo-sso-store";

function transaction(index: number) {
  return {
    nonce: `nonce-${index}`,
    verifier: `verifier-${index}`,
    intent: "login" as const,
    nativeOrigin: "https://server.example",
    installationId: "11111111-1111-4111-8111-111111111111",
    expiresAt: Date.now() + 60_000,
  };
}

beforeEach(() => {
  memory.value = { links: [], transactions: [] };
});

it("allows only one concurrent consumer for an SSO state", async () => {
  await savePanelavoSsoTransaction("state-one", transaction(1));
  const results = await Promise.all([
    consumePanelavoSsoTransaction("state-one"),
    consumePanelavoSsoTransaction("state-one"),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
});

it("bounds outstanding browser transactions after expiry sweeping", async () => {
  for (let index = 0; index < 1_005; index += 1)
    await savePanelavoSsoTransaction(`state-${index}`, transaction(index));
  expect(memory.value.transactions).toHaveLength(1_000);
});

it("keeps encrypted server-list credentials out of public SSO link results", async () => {
  const saved = await savePanelavoSsoLink({
    subject: "cloud-user-one",
    cloudUsername: "Cloud Alice",
    installationId: "11111111-1111-4111-8111-111111111111",
    localUserId: "local-user-one",
    localUsername: "alice",
    connectionId: "22222222-2222-4222-8222-222222222222",
    mcpClientId: "client-one",
    grantId: "grant-one",
  });
  const token = `psl_${"a".repeat(43)}`;
  await savePanelavoServerListCredential(saved.id, "local-user-one", {
    token,
    expiresAt: Date.now() + 60_000,
  });

  expect(JSON.stringify(memory.value)).toContain(token);
  const publicLinks = await listPanelavoSsoLinks("local-user-one");
  expect(publicLinks).toHaveLength(1);
  expect(publicLinks[0]).not.toHaveProperty("serverListToken");
  expect(publicLinks[0]).not.toHaveProperty("serverListExpiresAt");
  expect(JSON.stringify(publicLinks)).not.toContain(token);
});

it("rebinds only an exact existing SSO identity and preserves its link", async () => {
  const saved = await savePanelavoSsoLink({
    subject: "cloud-user-one",
    installationId: "11111111-1111-4111-8111-111111111111",
    localUserId: "local-user-one",
    localUsername: "alice",
    connectionId: "22222222-2222-4222-8222-222222222222",
    mcpClientId: "client-one",
    grantId: "grant-one",
  });
  const exact = {
    id: saved.id,
    issuer: saved.issuer,
    subject: saved.subject,
    installationId: saved.installationId,
    localUserId: saved.localUserId,
    connectionId: saved.connectionId,
    previousMcpClientId: saved.mcpClientId,
    previousGrantId: saved.grantId,
    mcpClientId: "client-two",
    grantId: "grant-two",
  };

  await expect(
    rebindPanelavoSsoLinkCredential({
      ...exact,
      localUserId: "different-user",
    }),
  ).resolves.toBeNull();
  const rebound = await rebindPanelavoSsoLinkCredential(exact);
  expect(rebound).toMatchObject({
    id: saved.id,
    subject: saved.subject,
    localUserId: saved.localUserId,
    localUsername: saved.localUsername,
    connectionId: saved.connectionId,
    mcpClientId: "client-two",
    grantId: "grant-two",
    createdAt: saved.createdAt,
  });
});
