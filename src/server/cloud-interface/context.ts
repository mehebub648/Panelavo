import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import { isMcpCloudInterfaceGrantActive } from "@/server/mcp/oauth";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { jsonStore } from "@/server/storage/json-store";

const CONTEXT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const CLOUD_INTERFACE_TICKET_LIFETIME_MS = 2 * 60 * 1000;
const MAX_CONTEXTS = 1_000;
const MAX_TICKETS = 1_000;
const BINDING_PATTERN = /^[a-f0-9]{64}$/i;
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type CloudInterfaceContext = {
  id: string;
  userId: string;
  username: string;
  grantId: string;
  cloudBinding: string;
  connectionId?: string;
  expiresAt: number;
  approvedAt?: number;
  ssoReady?: { linkId: string; expiresAt: number };
};

type LaunchTicket = {
  hash: string;
  contextId: string;
  expiresAt: number;
};

type CloudInterfaceStore = {
  contexts: CloudInterfaceContext[];
  tickets: LaunchTicket[];
};

function emptyStore(): CloudInterfaceStore {
  return { contexts: [], tickets: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeStore(value: unknown): CloudInterfaceStore {
  if (!isRecord(value)) return emptyStore();
  const contexts = Array.isArray(value.contexts)
    ? value.contexts.filter((candidate): candidate is CloudInterfaceContext => {
        if (!isRecord(candidate)) return false;
        return (
          typeof candidate.id === "string" &&
          candidate.id.length > 0 &&
          typeof candidate.userId === "string" &&
          candidate.userId.length > 0 &&
          typeof candidate.username === "string" &&
          candidate.username.length > 0 &&
          typeof candidate.grantId === "string" &&
          candidate.grantId.length > 0 &&
          typeof candidate.cloudBinding === "string" &&
          BINDING_PATTERN.test(candidate.cloudBinding) &&
          (candidate.connectionId === undefined ||
            (typeof candidate.connectionId === "string" &&
              /^[0-9a-f-]{36}$/i.test(candidate.connectionId))) &&
          typeof candidate.expiresAt === "number" &&
          Number.isFinite(candidate.expiresAt) &&
          (candidate.approvedAt === undefined ||
            (typeof candidate.approvedAt === "number" &&
              Number.isFinite(candidate.approvedAt)))
          && (candidate.ssoReady === undefined ||
            (isRecord(candidate.ssoReady) &&
              typeof candidate.ssoReady.linkId === "string" &&
              typeof candidate.ssoReady.expiresAt === "number" &&
              Number.isFinite(candidate.ssoReady.expiresAt)))
        );
      })
    : [];
  const contextIds = new Set(contexts.map((context) => context.id));
  const tickets = Array.isArray(value.tickets)
    ? value.tickets.filter((candidate): candidate is LaunchTicket => {
        if (!isRecord(candidate)) return false;
        return (
          typeof candidate.hash === "string" &&
          TICKET_PATTERN.test(candidate.hash) &&
          typeof candidate.contextId === "string" &&
          contextIds.has(candidate.contextId) &&
          typeof candidate.expiresAt === "number" &&
          Number.isFinite(candidate.expiresAt)
        );
      })
    : [];
  return {
    contexts: contexts.slice(-MAX_CONTEXTS),
    tickets: tickets.slice(-MAX_TICKETS),
  };
}

const store = jsonStore<CloudInterfaceStore>(
  "cloud-interface.json",
  emptyStore,
  normalizeStore,
  true,
);

const globalCloudInterface = globalThis as typeof globalThis & {
  __panelCloudInterfaceMutation?: Promise<void>;
};
globalCloudInterface.__panelCloudInterfaceMutation ??= Promise.resolve();

function ticketHash(ticket: string) {
  return createHash("sha256").update(ticket, "ascii").digest("base64url");
}

function sweep(state: CloudInterfaceStore, now = Date.now()) {
  state.tickets = state.tickets.filter((ticket) => ticket.expiresAt > now);
  for (const context of state.contexts)
    if (context.ssoReady && context.ssoReady.expiresAt <= now)
      delete context.ssoReady;
  if (state.contexts.length > MAX_CONTEXTS)
    state.contexts = state.contexts.slice(-MAX_CONTEXTS);
  if (state.tickets.length > MAX_TICKETS)
    state.tickets = state.tickets.slice(-MAX_TICKETS);
}

async function mutateStore<T>(
  operation: (state: CloudInterfaceStore) => T | Promise<T>,
) {
  let resolveResult!: (value: T | PromiseLike<T>) => void;
  let rejectResult!: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const queued = globalCloudInterface.__panelCloudInterfaceMutation!.then(
    async () => {
      try {
        const state = await store.load();
        sweep(state);
        const value = await operation(state);
        await store.save(state);
        resolveResult(value);
      } catch (error) {
        rejectResult(error);
      }
    },
  );
  globalCloudInterface.__panelCloudInterfaceMutation = queued.catch(
    () => undefined,
  );
  return result;
}

async function readStore<T>(operation: (state: CloudInterfaceStore) => T) {
  await globalCloudInterface.__panelCloudInterfaceMutation;
  const state = await store.load();
  sweep(state);
  return operation(state);
}

async function contextIsLive(context: CloudInterfaceContext) {
  return (
    context.expiresAt > Date.now() &&
    (await isMcpCloudInterfaceGrantActive(context.grantId, context.userId))
  );
}

export async function loadCloudInterfaceContextForApproval(id: string) {
  if (!id) return null;
  const context = await readStore(
    (state) => state.contexts.find((candidate) => candidate.id === id) ?? null,
  );
  if (!context || !(await contextIsLive(context))) return null;
  return context;
}

export async function loadContext(id: string) {
  const context = await loadCloudInterfaceContextForApproval(id);
  return context?.approvedAt ? context : null;
}

export async function prepareContext(
  actor: PanelActor,
  cloudBinding: string,
  connectionId?: string,
) {
  const binding = cloudBinding.toLowerCase();
  if (!BINDING_PATTERN.test(binding))
    throw new AppError(
      "INVALID_REQUEST",
      "The Panelavo Cloud server binding is invalid.",
      400,
    );
  if (actor.authentication !== "mcp" || !actor.credentialId)
    throw new AppError(
      "FORBIDDEN",
      "A live Panelavo Cloud OAuth connection is required.",
      403,
    );
  const userId = String(actor.user.id);
  if (
    !(await isMcpCloudInterfaceGrantActive(actor.credentialId, userId))
  )
    throw new AppError(
      "FORBIDDEN",
      "This Panelavo Cloud connection is no longer active.",
      403,
    );
  const panelDomain = getPanelPublicDomain();
  if (!panelDomain)
    throw new AppError(
      "INTERNAL_ERROR",
      "This server has no verified public Panelavo address.",
      503,
    );

  const now = Date.now();
  const ticket = randomBytes(32).toString("base64url");
  const context = await mutateStore((state) => {
    let current = state.contexts.find(
      (candidate) =>
        candidate.grantId === actor.credentialId &&
        candidate.cloudBinding === binding &&
        candidate.expiresAt > now,
    );
    if (!current) {
      const replacedIds = new Set(
        state.contexts
          .filter(
            (candidate) =>
              candidate.grantId === actor.credentialId &&
              candidate.cloudBinding === binding,
          )
          .map((candidate) => candidate.id),
      );
      state.contexts = state.contexts.filter(
        (candidate) => !replacedIds.has(candidate.id),
      );
      state.tickets = state.tickets.filter(
        (candidate) => !replacedIds.has(candidate.contextId),
      );
      current = {
        id: randomUUID(),
        userId,
        username: actor.user.username,
        grantId: actor.credentialId!,
        cloudBinding: binding,
        ...(connectionId ? { connectionId } : {}),
        expiresAt: now + CONTEXT_LIFETIME_MS,
      };
      state.contexts.push(current);
    } else {
      current.userId = userId;
      current.username = actor.user.username;
      if (connectionId) current.connectionId = connectionId;
    }
    state.tickets.push({
      hash: ticketHash(ticket),
      contextId: current.id,
      expiresAt: now + CLOUD_INTERFACE_TICKET_LIFETIME_MS,
    });
    return { ...current };
  });

  return {
    launchUrl: `https://${panelDomain}/cloud-interface/start?ticket=${ticket}`,
    userId: context.userId,
    username: context.username,
    ...(context.connectionId ? { connectionId: context.connectionId } : {}),
  };
}

export async function markCloudInterfaceSsoReady(
  id: string,
  linkId: string,
) {
  const context = await loadContext(id);
  if (!context) return null;
  return mutateStore((state) => {
    const current = state.contexts.find((candidate) => candidate.id === id);
    if (!current?.approvedAt) return null;
    current.ssoReady = {
      linkId,
      expiresAt: Math.min(current.expiresAt, Date.now() + 10 * 60_000),
    };
    return { ...current };
  });
}

export async function consumeCloudInterfaceSsoReady(id: string) {
  const ready = await mutateStore((state) => {
    const current = state.contexts.find((candidate) => candidate.id === id);
    if (!current?.ssoReady || current.ssoReady.expiresAt <= Date.now())
      return null;
    const result = { ...current.ssoReady };
    delete current.ssoReady;
    return result;
  });
  return ready;
}

export async function discardCloudInterfaceSsoReadyForLink(linkId: string) {
  await mutateStore((state) => {
    for (const context of state.contexts)
      if (context.ssoReady?.linkId === linkId) delete context.ssoReady;
  });
}

export async function consumeTicket(ticket: string) {
  if (!TICKET_PATTERN.test(ticket)) return null;
  const hash = ticketHash(ticket);
  const context = await mutateStore((state) => {
    const index = state.tickets.findIndex(
      (candidate) => candidate.hash === hash,
    );
    if (index < 0) return null;
    const [record] = state.tickets.splice(index, 1);
    if (!record || record.expiresAt <= Date.now()) return null;
    const current = state.contexts.find(
      (candidate) => candidate.id === record.contextId,
    );
    return current ? { ...current } : null;
  });
  if (!context || !(await contextIsLive(context))) return null;
  return context;
}

export async function resolveCloudInterfaceContext(cookieValue?: string) {
  if (!cookieValue) return null;
  const [{ verifyCloudInterfaceCookie }, { appSecret }] = await Promise.all([
    import("@/lib/cloud-interface-cookie"),
    import("@/server/auth/session"),
  ]);
  const signed = await verifyCloudInterfaceCookie(cookieValue, appSecret());
  if (!signed || signed.expiresAt <= Date.now()) return null;
  const context = await loadContext(signed.id);
  if (!context || context.expiresAt !== signed.expiresAt) return null;
  return context;
}

export async function resolveCloudInterfaceContextForApproval(
  cookieValue?: string,
) {
  if (!cookieValue) return null;
  const [{ verifyCloudInterfaceCookie }, { appSecret }] = await Promise.all([
    import("@/lib/cloud-interface-cookie"),
    import("@/server/auth/session"),
  ]);
  const signed = await verifyCloudInterfaceCookie(cookieValue, appSecret());
  if (!signed || signed.expiresAt <= Date.now()) return null;
  const context = await loadCloudInterfaceContextForApproval(signed.id);
  if (!context || context.expiresAt !== signed.expiresAt) return null;
  return context;
}

export async function approveCloudInterfaceContext(id: string) {
  const pending = await loadCloudInterfaceContextForApproval(id);
  if (!pending) return null;
  const context = await mutateStore((state) => {
    const current = state.contexts.find((candidate) => candidate.id === id);
    if (!current || current.expiresAt <= Date.now()) return null;
    current.approvedAt = Date.now();
    return { ...current };
  });
  if (!context || !(await contextIsLive(context))) return null;
  return context;
}

export async function discardCloudInterfaceContext(id: string) {
  await mutateStore((state) => {
    state.contexts = state.contexts.filter((context) => context.id !== id);
    state.tickets = state.tickets.filter(
      (ticket) => ticket.contextId !== id,
    );
  });
}
