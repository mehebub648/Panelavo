import { createHash, randomUUID } from "node:crypto";
import { encryptedJsonStore } from "@/server/storage/encrypted-json-store";

export const PANELAVO_SSO_ISSUER = "https://panelavo.cloud";
export const PANELAVO_SSO_TRANSACTION_COOKIE =
  "__Host-panelavo_sso_transaction";

export type PanelavoSsoLink = {
  id: string;
  issuer: typeof PANELAVO_SSO_ISSUER;
  subject: string;
  installationId: string;
  localUserId: string;
  localUsername: string;
  connectionId: string;
  mcpClientId: string;
  grantId: string;
  cloudUsername?: string;
  serverListToken?: string;
  serverListExpiresAt?: number;
  createdAt: number;
};

export type PublicPanelavoSsoLink = Omit<
  PanelavoSsoLink,
  "serverListToken" | "serverListExpiresAt"
>;

export type PanelavoSsoTransaction = {
  stateHash: string;
  nonce: string;
  verifier: string;
  intent: "login" | "link";
  nativeOrigin: string;
  installationId: string;
  localUserId?: string;
  localUsername?: string;
  contextId?: string;
  connectionId?: string;
  expiresAt: number;
};

type Store = {
  links: PanelavoSsoLink[];
  transactions: PanelavoSsoTransaction[];
};
const MAX_TRANSACTIONS = 1_000;
const store = encryptedJsonStore<Store>("panelavo-sso.enc", () => ({
  links: [],
  transactions: [],
}));
const globalPanelavoSso = globalThis as typeof globalThis & {
  __panelavoSsoStoreMutation?: Promise<unknown>;
};
globalPanelavoSso.__panelavoSsoStoreMutation ??= Promise.resolve();

function hash(value: string) {
  return createHash("sha256").update(value, "ascii").digest("base64url");
}

async function mutate<T>(operation: (value: Store) => T | Promise<T>) {
  let result!: T;
  const next = globalPanelavoSso.__panelavoSsoStoreMutation!.then(async () => {
    const value = await store.load();
    value.transactions = (value.transactions ?? []).filter(
      (item) => item.expiresAt > Date.now(),
    );
    value.links ??= [];
    result = await operation(value);
    if (value.transactions.length > MAX_TRANSACTIONS)
      value.transactions = value.transactions.slice(-MAX_TRANSACTIONS);
    await store.save(value);
  });
  globalPanelavoSso.__panelavoSsoStoreMutation = next.catch(() => undefined);
  await next;
  return result;
}

export async function savePanelavoSsoTransaction(
  state: string,
  transaction: Omit<PanelavoSsoTransaction, "stateHash">,
) {
  await mutate((value) => {
    value.transactions = value.transactions.filter(
      (item) => item.stateHash !== hash(state),
    );
    value.transactions.push({ ...transaction, stateHash: hash(state) });
  });
}

export function consumePanelavoSsoTransaction(state: string) {
  return mutate((value) => {
    const stateHash = hash(state);
    const index = value.transactions.findIndex(
      (item) => item.stateHash === stateHash,
    );
    if (index < 0) return null;
    const [transaction] = value.transactions.splice(index, 1);
    return transaction?.expiresAt > Date.now() ? transaction : null;
  });
}

export function listPanelavoSsoLinks(localUserId: string) {
  return mutate((value) =>
    value.links
      .filter((link) => link.localUserId === localUserId)
      .map(publicLink),
  );
}

function publicLink(link: PanelavoSsoLink): PublicPanelavoSsoLink {
  const safe = { ...link };
  delete safe.serverListToken;
  delete safe.serverListExpiresAt;
  return safe;
}

export function listInternalPanelavoSsoLinks(localUserId: string) {
  return mutate((value) =>
    value.links
      .filter((link) => link.localUserId === localUserId)
      .map((link) => ({ ...link })),
  );
}

export function findPanelavoSsoLink(input: {
  issuer: string;
  subject: string;
  installationId: string;
  localUserId: string;
  connectionId: string;
}) {
  return mutate(
    (value) =>
      value.links.find(
        (link) =>
          link.issuer === input.issuer &&
          link.subject === input.subject &&
          link.installationId === input.installationId &&
          link.localUserId === input.localUserId &&
          link.connectionId === input.connectionId,
      ) ?? null,
  );
}

export function rebindPanelavoSsoLinkCredential(input: {
  id: string;
  issuer: string;
  subject: string;
  installationId: string;
  localUserId: string;
  connectionId: string;
  previousMcpClientId: string;
  previousGrantId: string;
  mcpClientId: string;
  grantId: string;
}) {
  return mutate((value) => {
    const link = value.links.find(
      (candidate) =>
        candidate.id === input.id &&
        candidate.issuer === input.issuer &&
        candidate.subject === input.subject &&
        candidate.installationId === input.installationId &&
        candidate.localUserId === input.localUserId &&
        candidate.connectionId === input.connectionId &&
        candidate.mcpClientId === input.previousMcpClientId &&
        candidate.grantId === input.previousGrantId,
    );
    if (!link) return null;
    link.mcpClientId = input.mcpClientId;
    link.grantId = input.grantId;
    return { ...link };
  });
}

export function getPanelavoSsoLink(id: string) {
  return mutate((value) => value.links.find((link) => link.id === id) ?? null);
}

export function savePanelavoServerListCredential(
  id: string,
  localUserId: string,
  credential: { token: string; expiresAt: number },
) {
  return mutate((value) => {
    const link = value.links.find(
      (candidate) =>
        candidate.id === id && candidate.localUserId === localUserId,
    );
    if (!link) return null;
    link.serverListToken = credential.token;
    link.serverListExpiresAt = credential.expiresAt;
    return { ...link };
  });
}

export function savePanelavoSsoLink(
  input: Omit<PanelavoSsoLink, "id" | "createdAt" | "issuer">,
) {
  return mutate((value) => {
    const current = value.links.find(
      (link) =>
        link.installationId === input.installationId &&
        link.localUserId === input.localUserId &&
        link.connectionId === input.connectionId,
    );
    if (current) {
      Object.assign(current, input, { issuer: PANELAVO_SSO_ISSUER });
      return { ...current };
    }
    const link: PanelavoSsoLink = {
      ...input,
      id: randomUUID(),
      issuer: PANELAVO_SSO_ISSUER,
      createdAt: Date.now(),
    };
    value.links.push(link);
    return { ...link };
  });
}

export function removePanelavoSsoLink(id: string, localUserId: string) {
  return mutate((value) => {
    const current = value.links.find(
      (link) => link.id === id && link.localUserId === localUserId,
    );
    if (!current) return null;
    value.links = value.links.filter((link) => link.id !== id);
    return current;
  });
}

export async function isPanelavoSsoLinkActive(id: string, localUserId: string) {
  const link = await mutate((value) =>
    value.links.find((candidate) => candidate.id === id),
  );
  if (!link || link.localUserId !== localUserId) return false;
  const { isMcpCloudInterfaceGrantActive } = await import("@/server/mcp/oauth");
  return isMcpCloudInterfaceGrantActive(link.grantId, link.localUserId);
}
