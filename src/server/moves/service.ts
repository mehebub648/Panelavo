import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch } from "node:os";
import { z } from "zod";
import type { PanelActor } from "@/server/auth/site-access";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import {
  parsePublicOrigin,
  postPublicJson,
} from "@/server/network/public-origin";
import { getSystemStatus } from "@/server/network/system-status";
import { audit, auditContext } from "@/server/security/log";
import {
  getPanelKnownDomains,
  getPanelPublicDomain,
} from "@/server/sites/panel-self";
import { getAllSiteMeta } from "@/server/sites/site-meta";
import { encryptedJsonStore } from "@/server/storage/encrypted-json-store";
import { checkMove, type MoveCheck, type MoveTarget } from "./check";
import {
  buildMoveInventory,
  moveInventorySchema,
  type MoveInventory,
} from "./inventory";
import {
  decodePairingCode,
  encodePairingCode,
  matchCode,
  newMoveKey,
  publicKeySchema,
  signOffer,
  verifyOffer,
} from "./pairing";

const CODE_LIFETIME_MS = 24 * 60 * 60_000;
const OFFER_LIFETIME_MS = 7 * 24 * 60 * 60_000;
const MAX_CLOCK_DIFFERENCE_MS = 10 * 60_000;
const MAX_INCOMING = 10;

type KeyPair = { publicKey: string; privateKey: string };
type Offer = {
  origin: string;
  publicKey: string;
  sentAt: number;
  receivedAt: number;
  inventory: MoveInventory;
};
type Incoming = KeyPair & {
  id: string;
  createdAt: number;
  expiresAt: number;
  createdBy: string;
  offer?: Offer;
};
type Outgoing = KeyPair & {
  domain: string;
  siteId: string;
  pairingId: string;
  origin: string;
  targetKey: string;
  createdAt: number;
  sentAt?: number;
};
type State = { incoming: Incoming[]; outgoing: Outgoing[] };

// Each server keeps its own private key here; later steps of a move sign with it.
const store = encryptedJsonStore<State>("site-moves.enc", () => ({
  incoming: [],
  outgoing: [],
}));

const offerSchema = z
  .object({
    payload: z.string().min(2).max(100_000),
    publicKey: publicKeySchema,
    signature: z.string().max(100),
  })
  .strict();
const payloadSchema = z.object({
  pairingId: z.string().uuid(),
  target: z.string().max(300),
  source: z.string().max(300),
  sentAt: z.number().int(),
  inventory: moveInventorySchema,
});

export type IncomingMove = {
  id: string;
  createdAt: number;
  expiresAt: number;
  /** Only while the code is still waiting for a website. */
  code?: string;
  offer?: {
    origin: string;
    receivedAt: number;
    matchCode: string;
    inventory: MoveInventory;
  };
};
export type OutgoingMove = {
  origin: string;
  sentAt: number;
  matchCode: string;
};

function assertSuperAdmin(actor: PanelActor) {
  if (
    actor.authentication !== "session" ||
    actor.user.panelRole !== "super-admin"
  )
    throw new AppError(
      "FORBIDDEN",
      "Only a signed-in Super Admin can move websites between servers.",
      403,
    );
}

function ownOrigin() {
  const domain = getPanelPublicDomain();
  if (!domain)
    throw new AppError(
      "INVALID_REQUEST",
      "This panel has no public HTTPS address yet. Set it in Settings first.",
      409,
    );
  return parsePublicOrigin(`https://${domain}`);
}

const notFound = () =>
  new AppError("INVALID_REQUEST", "This move no longer exists.", 404);

function publicIncoming(item: Incoming): IncomingMove {
  return {
    id: item.id,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    ...(item.offer
      ? {
          offer: {
            origin: item.offer.origin,
            receivedAt: item.offer.receivedAt,
            matchCode: matchCode(
              item.id,
              item.publicKey,
              item.offer.publicKey,
            ),
            inventory: item.offer.inventory,
          },
        }
      : {
          code: encodePairingCode({
            origin: ownOrigin(),
            id: item.id,
            publicKey: item.publicKey,
          }),
        }),
  };
}

function publicOutgoing(item: Outgoing | undefined): OutgoingMove | null {
  return item?.sentAt
    ? {
        origin: item.origin,
        sentAt: item.sentAt,
        matchCode: matchCode(item.pairingId, item.targetKey, item.publicKey),
      }
    : null;
}

const live = (item: Incoming) => item.expiresAt > Date.now();

// ---- New server -----------------------------------------------------------

export async function listIncomingMoves(actor: PanelActor) {
  assertSuperAdmin(actor);
  return (await store.load()).incoming.filter(live).map(publicIncoming).reverse();
}

export async function createMoveCode(actor: PanelActor) {
  assertSuperAdmin(actor);
  ownOrigin();
  const now = Date.now();
  const item: Incoming = {
    id: randomUUID(),
    ...newMoveKey(),
    createdAt: now,
    expiresAt: now + CODE_LIFETIME_MS,
    createdBy: actor.user.username,
  };
  await store.mutate((state) => {
    state.incoming = state.incoming.filter(live);
    if (state.incoming.length >= MAX_INCOMING)
      throw new AppError(
        "INVALID_REQUEST",
        "Too many open moves. Remove one you no longer need.",
        409,
      );
    state.incoming.push(item);
  });
  await audit(
    "site_moves.code_created",
    "success",
    auditContext({
      actor: actor.user,
      target: { type: "server", id: "site-moves" },
    }),
  );
  return publicIncoming(item);
}

export async function removeIncomingMove(actor: PanelActor, id: string) {
  assertSuperAdmin(actor);
  const removed = await store.mutate((state) => {
    const item = state.incoming.find((entry) => entry.id === id);
    if (!item) throw notFound();
    state.incoming = state.incoming.filter((entry) => entry !== item);
    return item;
  });
  await audit(
    "site_moves.removed",
    "success",
    auditContext({
      actor: actor.user,
      target: {
        type: "server",
        id: removed.offer?.inventory.domain ?? "site-moves",
      },
    }),
  );
  return { removed: true };
}

/**
 * Public: the old server posts a website's description here. Holding the code
 * lets it propose one website and nothing else. The first sender's key is kept
 * and only that sender can update the description afterwards.
 */
export async function receiveMoveOffer(submitted: unknown) {
  const input = offerSchema.parse(submitted);
  const rejected = () =>
    new AppError(
      "FORBIDDEN",
      "This move code is not valid here or has expired.",
      403,
    );
  if (!verifyOffer(input.payload, input.signature, input.publicKey))
    throw rejected();
  let decoded: unknown;
  try {
    decoded = JSON.parse(input.payload);
  } catch {
    throw rejected();
  }
  const payload = payloadSchema.parse(decoded);
  const origin = parsePublicOrigin(payload.source);
  const now = Date.now();
  if (
    payload.target !== ownOrigin() ||
    Math.abs(now - payload.sentAt) > MAX_CLOCK_DIFFERENCE_MS
  )
    throw rejected();
  await store.mutate((state) => {
    const item = state.incoming.find(
      (entry) => entry.id === payload.pairingId && live(entry),
    );
    if (
      !item ||
      (item.offer &&
        (item.offer.publicKey !== input.publicKey ||
          item.offer.origin !== origin ||
          item.offer.inventory.domain !== payload.inventory.domain ||
          item.offer.sentAt >= payload.sentAt))
    )
      throw rejected();
    item.offer = {
      origin,
      publicKey: input.publicKey,
      sentAt: payload.sentAt,
      receivedAt: now,
      inventory: payload.inventory,
    };
    item.expiresAt = now + OFFER_LIFETIME_MS;
  });
  await audit(
    "site_moves.offer_received",
    "success",
    auditContext({
      target: { type: "server", id: payload.inventory.domain },
      details: { source: origin },
    }),
  );
  return { received: true };
}

async function databaseNamesHere(actor: PanelActor, domains: string[]) {
  const client = getCloudPanelClient();
  const names: string[] = [];
  const users: string[] = [];
  let next = 0;
  // Three at a time: each read is a privileged broker call.
  await Promise.all(
    Array.from({ length: Math.min(3, domains.length) }, async () => {
      while (next < domains.length) {
        const section = (await client.getSiteSection(
          actor.cloudPanel,
          domains[next++],
          "databases",
        )) as { items?: { name: string; users?: string[] }[] };
        for (const item of section.items ?? []) {
          names.push(item.name);
          users.push(...(item.users ?? []));
        }
      }
    }),
  );
  return { names, users };
}

async function describeTarget(
  actor: PanelActor,
  inventory: MoveInventory,
): Promise<MoveTarget> {
  const client = getCloudPanelClient();
  const [sites, options, meta, status] = await Promise.all([
    client.listSites(actor.cloudPanel),
    client.getSiteCreationOptions(actor.cloudPanel),
    getAllSiteMeta(),
    getSystemStatus(),
  ]);
  const [storage, info, passwd, databases] = await Promise.all([
    client.getServerStorage(actor.cloudPanel).catch(() => null),
    inventory.type === "docker"
      ? client.getServerInfo(actor.cloudPanel).catch(() => null)
      : null,
    // World-readable names only; it also lists users without a website.
    readFile("/etc/passwd", "utf8").catch(() => null),
    inventory.databases.length
      ? databaseNamesHere(
          actor,
          sites.map((site) => site.domain),
        ).catch(() => null)
      : null,
  ]);
  return {
    origin: ownOrigin(),
    arch: arch(),
    addressesReady: status.ready,
    phpVersions: options.phpVersions,
    nodeVersions: options.nodeVersions,
    pythonVersions: options.pythonVersions,
    reservedPorts: options.reservedPorts,
    domains: [
      ...getPanelKnownDomains(),
      ...sites.map((site) => site.domain.toLowerCase()),
      ...Object.entries(meta).flatMap(([domain, item]) => [
        domain,
        ...item.aliases.map((alias) => alias.toLowerCase()),
      ]),
    ],
    siteIds: Object.values(meta).map((item) => item.id),
    systemUsers:
      passwd?.split("\n").map((line) => line.split(":")[0]).filter(Boolean) ??
      null,
    databaseNames: databases?.names ?? null,
    databaseUsers: databases?.users ?? null,
    dockerInstalled: info
      ? info.software.some((item) => item.name === "Docker")
      : null,
    availableBytes: storage?.availableBytes ?? null,
  };
}

export async function checkIncomingMove(
  actor: PanelActor,
  id: string,
): Promise<MoveCheck> {
  assertSuperAdmin(actor);
  const item = (await store.load()).incoming.find(
    (entry) => entry.id === id && live(entry),
  );
  if (!item?.offer) throw notFound();
  const { inventory, origin } = item.offer;
  return checkMove(inventory, origin, await describeTarget(actor, inventory));
}

// ---- Old server -----------------------------------------------------------

/** The stored pairing of this exact website, not of an earlier one with its domain. */
const isFor = (item: Outgoing, domain: string, siteId: string) =>
  item.domain === domain && item.siteId === siteId;

async function outgoingSite(actor: PanelActor, requestedDomain: string) {
  assertSuperAdmin(actor);
  const site = (
    await getCloudPanelClient().listSites(actor.cloudPanel)
  ).find(
    (entry) => entry.domain.toLowerCase() === requestedDomain.toLowerCase(),
  );
  if (!site) throw new AppError("SITE_NOT_FOUND", "Website not found.", 404);
  return { domain: site.domain.toLowerCase(), siteId: site.id };
}

export async function getOutgoingMove(
  actor: PanelActor,
  requestedDomain: string,
) {
  const { domain, siteId } = await outgoingSite(actor, requestedDomain);
  return publicOutgoing(
    (await store.load()).outgoing.find((item) => isFor(item, domain, siteId)),
  );
}

/** Sends the website's description to the new server; without a code, again. */
export async function sendMoveOffer(
  actor: PanelActor,
  requestedDomain: string,
  submittedCode?: string,
) {
  const { domain, siteId } = await outgoingSite(actor, requestedDomain);
  const source = ownOrigin();
  const code = submittedCode ? decodePairingCode(submittedCode) : undefined;
  if (code?.origin === source)
    throw new AppError(
      "INVALID_REQUEST",
      "This code was created on this same server. Create it on the new server.",
      400,
    );
  const inventory = await buildMoveInventory(actor, domain);
  // The key is saved before sending: if the answer is lost, a retry with the
  // same code still comes from the sender that the new server knows.
  const pairing = await store.mutate((state) => {
    const current = state.outgoing.find((item) => isFor(item, domain, siteId));
    if (!code) {
      if (!current) throw notFound();
      return current;
    }
    if (current?.pairingId === code.id && current.targetKey === code.publicKey)
      return current;
    const next: Outgoing = {
      domain,
      siteId,
      pairingId: code.id,
      origin: code.origin,
      targetKey: code.publicKey,
      ...newMoveKey(),
      createdAt: Date.now(),
    };
    state.outgoing = state.outgoing.filter((item) => item.domain !== domain);
    state.outgoing.push(next);
    return next;
  });
  const sentAt = Date.now();
  const payload = JSON.stringify({
    pairingId: pairing.pairingId,
    target: pairing.origin,
    source,
    sentAt,
    inventory,
  });
  const context = auditContext({
    actor: actor.user,
    target: { type: "site", id: domain },
    details: { destination: pairing.origin },
  });
  try {
    await postPublicJson(pairing.origin, "/api/site-moves/offer", {
      payload,
      publicKey: pairing.publicKey,
      signature: signOffer(payload, pairing.privateKey),
    });
  } catch (error) {
    await audit("site_moves.offer_sent", "failure", context);
    throw new AppError(
      "REMOTE_ERROR",
      `${pairing.origin} did not accept the website. Check that the code is not older than 24 hours or already used for another website, that both servers' clocks are right, and that the new server runs this Panelavo version or later. (${error instanceof AppError ? error.message : "No answer."})`,
      502,
    );
  }
  const saved = await store.mutate((state) => {
    const item = state.outgoing.find(
      (entry) => entry.pairingId === pairing.pairingId && entry.domain === domain,
    );
    if (item) item.sentAt = sentAt;
    return item;
  });
  await audit("site_moves.offer_sent", "success", context);
  return publicOutgoing(saved);
}

export async function removeOutgoingMove(
  actor: PanelActor,
  requestedDomain: string,
) {
  const { domain } = await outgoingSite(actor, requestedDomain);
  await store.mutate((state) => {
    state.outgoing = state.outgoing.filter((item) => item.domain !== domain);
  });
  await audit(
    "site_moves.removed",
    "success",
    auditContext({ actor: actor.user, target: { type: "site", id: domain } }),
  );
  return { removed: true };
}
