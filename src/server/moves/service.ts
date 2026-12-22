import { randomUUID } from "node:crypto";
import { z } from "zod";
import packageJson from "../../../package.json";
import { LONG_DOWNTIME_SECONDS, formatSeconds } from "@/lib/site-moves";
import { domainValue } from "@/schemas/sites";
import { recordActivity } from "@/server/activity/site-activity";
import type { PanelActor } from "@/server/auth/site-access";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { listRootMoves } from "@/server/cloudpanel/live-client";
import {
  isPublicAddress,
  parsePublicOrigin,
  postPublicJson,
} from "@/server/network/public-origin";
import { getSystemStatus } from "@/server/network/system-status";
import { audit, auditContext } from "@/server/security/log";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { getAllSiteLabels } from "@/server/sites/site-labels";
import {
  allocateSiteId,
  categoryById,
  getAllSiteMeta,
  getLinkedServiceMeta,
  getSiteMeta,
  setSiteMeta,
  systemDomainFor,
} from "@/server/sites/site-meta";
import { getSiteRootOverrides } from "@/server/sites/site-root-overlay";
import type { CloudPanelSite } from "@/types/cloudpanel";
import type {
  IncomingRootMove,
  MoveIdentity,
  OutgoingRootMove,
  SiteMoveOperation,
} from "@/types/site-moves";
import {
  decodePairingCode,
  encodePairingCode,
  matchCode,
  newMoveKey,
  publicKeySchema,
  sameMatchCode,
  signOffer,
  sshKeySchema,
  verifyOffer,
} from "./pairing";
import { exportMoveRecords, resumeWebsiteWork } from "./records";
import { releaseReservation, releaseWebsites } from "./release";
import {
  moveStore,
  type OfferedWebsite,
  type ReceivedWebsite,
  type StoredIncomingMove,
  type StoredOutgoingMove,
} from "./store";

const CODE_LIFETIME_MS = 24 * 60 * 60_000;
const OFFER_LIFETIME_MS = 7 * 24 * 60 * 60_000;
const MAX_CLOCK_DIFFERENCE_MS = 10 * 60_000;
const MAX_INCOMING = 10;

const number = z.number().int().min(1).max(65535);
const websiteSchema = z.object({
  domain: domainValue,
  label: z.string().max(200).optional(),
  type: z.enum(["php", "nodejs", "static", "python", "reverse-proxy", "docker"]),
  panelVersion: z.string().max(40),
  aliases: z.array(domainValue).max(500),
  websites: z
    .array(
      z.object({
        domain: domainValue,
        number: number.optional(),
        category: z.string().max(40).optional(),
      }),
    )
    .min(1)
    .max(10),
});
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
  /** The new server's own key, returned so that a stale code is noticed. */
  targetSshKey: sshKeySchema,
  sentAt: z.number().int(),
  ssh: z.object({
    address: z.string().max(45),
    port: number,
    hostKey: sshKeySchema,
  }),
  website: websiteSchema,
});

export type IncomingMove = {
  id: string;
  createdAt: number;
  expiresAt: number;
  /** Only while the code is still waiting for a website. */
  code?: string;
  offer?: {
    origin: string;
    address: string;
    receivedAt: number;
    website: OfferedWebsite;
  };
  /** Set once the match code was confirmed. */
  move?: IncomingRootMove;
};
export type OutgoingMove = {
  origin: string;
  sentAt: number;
  matchCode: string;
  move: OutgoingRootMove | null;
};
export type MovePreview = {
  origin: string;
  websites: string[];
  redis: MoveIdentity["redis"];
};

export function assertSuperAdmin(actor: PanelActor) {
  if (actor.user.panelRole !== "super-admin")
    throw new AppError(
      "FORBIDDEN",
      "Only a Super Admin can move websites between servers.",
      403,
    );
}

/** Connecting two servers hands over a whole website, so a person does it. */
function assertBrowser(actor: PanelActor) {
  assertSuperAdmin(actor);
  if (actor.authentication !== "session")
    throw new AppError(
      "FORBIDDEN",
      "Two servers can only be connected in the browser, by a signed-in Super Admin.",
      403,
    );
}

const invalid = (message: string, status = 409) =>
  new AppError("INVALID_REQUEST", message, status);
const notFound = () => invalid("This move no longer exists.", 404);

function ownOrigin() {
  const domain = getPanelPublicDomain();
  if (!domain)
    throw invalid(
      "This panel has no public HTTPS address yet. Set it in Settings first.",
    );
  return parsePublicOrigin(`https://${domain}`);
}

const run = <T>(actor: PanelActor, operation: SiteMoveOperation) =>
  getCloudPanelClient().manageSiteMove(
    actor.cloudPanel,
    operation,
  ) as Promise<T>;

/** The audit log and the website's activity, for one step of a move. */
export async function recordMove(
  actor: PanelActor,
  action: string,
  site: string,
  summary: string,
  details?: Record<string, unknown>,
) {
  await audit(
    `site_moves.${action}`,
    "success",
    auditContext({
      actor: actor.user,
      target: { type: "site", id: site },
      ...(details ? { details } : {}),
    }),
  );
  await recordActivity(
    actor,
    site,
    { kind: "websites", action: `move.${action}`, summary },
    "success",
  );
}

// ---- New server -----------------------------------------------------------

const live = (item: StoredIncomingMove) =>
  Boolean(item.websites) || item.expiresAt > Date.now();

function publicIncoming(
  item: StoredIncomingMove,
  move?: IncomingRootMove,
): IncomingMove {
  return {
    id: item.id,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    ...(item.offer
      ? {
          offer: {
            origin: item.offer.origin,
            address: item.offer.ssh.address,
            receivedAt: item.offer.receivedAt,
            website: item.offer.website,
          },
        }
      : {
          code: encodePairingCode({
            origin: ownOrigin(),
            id: item.id,
            publicKey: item.publicKey,
            sshKey: item.sshKey,
          }),
        }),
    ...(item.websites && move ? { move } : {}),
  };
}

export async function listIncomingMoves(actor: PanelActor) {
  assertSuperAdmin(actor);
  const items = (await moveStore.load()).incoming.filter(live);
  // Root is only asked when a move has really started.
  const moves = items.some((item) => item.websites)
    ? (await listRootMoves()).incoming
    : [];
  return items
    .map((item) =>
      publicIncoming(
        item,
        moves.find((move) => move.id === item.id),
      ),
    )
    .reverse();
}

export async function createMoveCode(actor: PanelActor) {
  assertBrowser(actor);
  ownOrigin();
  const open = (await moveStore.load()).incoming.filter(live);
  if (open.length >= MAX_INCOMING)
    throw invalid("Too many open moves. Remove one you no longer need.");
  const id = randomUUID();
  const { publicKey: sshKey } = await run<{ publicKey: string }>(actor, {
    operation: "prepare",
    id,
  });
  const now = Date.now();
  const item: StoredIncomingMove = {
    id,
    ...newMoveKey(),
    sshKey: sshKeySchema.parse(sshKey),
    createdAt: now,
    expiresAt: now + CODE_LIFETIME_MS,
    createdBy: actor.user.username,
  };
  await moveStore.mutate((state) => {
    state.incoming = [...state.incoming.filter(live), item];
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

async function incomingItem(id: string) {
  const item = (await moveStore.load()).incoming.find(
    (entry) => entry.id === id && live(entry),
  );
  if (!item) throw notFound();
  return item;
}

/** One move of the list. */
export async function getIncomingMove(actor: PanelActor, id: string) {
  const move = (await listIncomingMoves(actor)).find((item) => item.id === id);
  if (!move) throw notFound();
  return move;
}

/** An incoming move whose match code was confirmed. */
async function startedItem(id: string) {
  const item = await incomingItem(id);
  if (!item.offer || !item.websites)
    throw invalid("Enter the match code of this move first.");
  return { ...item, offer: item.offer, websites: item.websites };
}


/** Removes a code, an offer or a finished move from the list. */
export async function removeIncomingMove(actor: PanelActor, id: string) {
  assertSuperAdmin(actor);
  const item = (await moveStore.load()).incoming.find(
    (entry) => entry.id === id,
  );
  if (!item) throw notFound();
  const move = item.websites
    ? (await listRootMoves()).incoming.find((entry) => entry.id === id)
    : undefined;
  // Root refuses as long as something of the website is on this server.
  await run(actor, { operation: "discard", id });
  if (move && !["moved", "closed"].includes(move.state))
    await releaseWebsites(item);
  await moveStore.mutate((state) => {
    state.incoming = state.incoming.filter((entry) => entry.id !== id);
  });
  await audit(
    "site_moves.removed",
    "success",
    auditContext({
      actor: actor.user,
      target: { type: "server", id: item.offer?.website.domain ?? "site-moves" },
    }),
  );
  return { removed: true };
}

/**
 * Public: the old server posts a website's description here. Holding the code
 * lets it propose one website and nothing else. The first sender's key is kept
 * and only that sender can update the description afterwards. Nothing connects
 * to that server before a Super Admin typed the match code it shows.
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
    Math.abs(now - payload.sentAt) > MAX_CLOCK_DIFFERENCE_MS ||
    payload.website.websites[0].domain !== payload.website.domain ||
    !/^[\d.]+$/.test(payload.ssh.address) ||
    !isPublicAddress(payload.ssh.address)
  )
    throw rejected();
  await moveStore.mutate((state) => {
    const item = state.incoming.find(
      (entry) => entry.id === payload.pairingId && live(entry),
    );
    if (
      !item ||
      item.sshKey !== payload.targetSshKey ||
      (item.offer &&
        (item.offer.publicKey !== input.publicKey ||
          item.offer.origin !== origin ||
          item.offer.website.domain !== payload.website.domain ||
          item.offer.sentAt >= payload.sentAt))
    )
      throw rejected();
    // What was confirmed with the match code never changes afterwards.
    if (item.websites) return;
    item.offer = {
      origin,
      publicKey: input.publicKey,
      sentAt: payload.sentAt,
      receivedAt: now,
      ssh: payload.ssh,
      website: payload.website,
    };
    item.expiresAt = now + OFFER_LIFETIME_MS;
  });
  await audit(
    "site_moves.offer_received",
    "success",
    auditContext({
      target: { type: "server", id: payload.website.domain },
      details: { source: origin },
    }),
  );
  return { received: true };
}

/**
 * Where each website of the move will live here. An address made from the old
 * server's IP gets this server's IP; every other address stays as it is. The
 * Panelavo number stays the same unless a website here has it.
 */
async function reserveWebsites(
  item: StoredIncomingMove & { offer: NonNullable<StoredIncomingMove["offer"]> },
  sites: CloudPanelSite[],
) {
  const { serverIp, baseDomain, ready, reason } = await getSystemStatus();
  const usedPorts = sites
    .map((site) => site.appPort)
    .filter((port): port is number => typeof port === "number");
  const websites: ReceivedWebsite[] = [];
  try {
    for (const website of item.offer.website.websites) {
      const { number: wanted } = website;
      const meta = await getAllSiteMeta();
      const assertFree = (domain: string) => {
        if (
          meta[domain] ||
          sites.some((site) => site.domain.toLowerCase() === domain)
        )
          throw invalid(`The website ${domain} already exists on this server.`);
      };
      if (wanted === undefined) {
        assertFree(website.domain);
        websites.push({ oldDomain: website.domain, domain: website.domain });
        continue;
      }
      const category = categoryById(website.category ?? "")?.id ?? "reserved";
      const taken =
        usedPorts.includes(wanted) ||
        Object.values(meta).some((entry) => entry.id === wanted);
      const id = taken
        ? (await allocateSiteId(category, usedPorts)).id
        : wanted;
      const generated = website.domain.startsWith(
        `site-${wanted}.${item.offer.ssh.address}.`,
      );
      if (generated && !ready)
        throw invalid(
          `This server cannot create website addresses yet. ${reason}`,
        );
      const domain = generated
        ? systemDomainFor(id, serverIp, baseDomain)
        : website.domain;
      assertFree(domain);
      await setSiteMeta(domain, { id, category, aliases: [], block: "none" });
      websites.push({ oldDomain: website.domain, domain, number: id, category });
    }
  } catch (error) {
    await releaseReservation(websites);
    throw error;
  }
  return { websites, serverIp };
}

/** Confirms the match code and lets root connect to the old server. */
export async function beginMove(actor: PanelActor, id: string, typed: string) {
  assertBrowser(actor);
  const item = await incomingItem(id);
  const { offer } = item;
  if (!offer) throw invalid("The old server has not sent the website yet.");
  if (item.websites) throw invalid("This move has started already.");
  const expected = matchCode({
    id: item.id,
    targetKey: item.publicKey,
    targetSshKey: item.sshKey,
    sourceKey: offer.publicKey,
    sourceHostKey: offer.ssh.hostKey,
  });
  if (!sameMatchCode(typed, expected))
    throw invalid(
      "This is not the match code of this move. Copy it from the website's Settings on the old server. If it still differs, remove this move: another server may have answered your code.",
      400,
    );
  const sites = await getCloudPanelClient().listSites(actor.cloudPanel);
  const { websites, serverIp } = await reserveWebsites(
    { ...item, offer },
    sites,
  );
  let move: IncomingRootMove;
  try {
    move = await run<IncomingRootMove>(actor, {
      operation: "begin",
      id,
      source: offer.ssh,
      address: serverIp,
      websites,
    });
  } catch (error) {
    await releaseReservation(websites);
    throw error;
  }
  await moveStore.mutate((state) => {
    const entry = state.incoming.find((candidate) => candidate.id === id);
    if (entry) entry.websites = websites;
  });
  await recordMove(
    actor,
    "started",
    websites[0].domain,
    `Started moving ${offer.website.domain} here from ${offer.origin}`,
    { source: offer.origin },
  );
  return publicIncoming({ ...item, websites }, move);
}

const STEPS = {
  copy: "Started copying the website",
  switch: "Switched the website to this server",
  return: "Sent the website back to the old server",
  cancel: "Cancelled the move and removed the copy",
  close: "Finished the move",
} as const;

export const incomingStepSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("begin"), matchCode: z.string().min(1).max(60) })
    .strict(),
  z.object({ action: z.literal("check") }).strict(),
  z
    .object({
      action: z.literal("copy"),
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      agreed: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("switch"),
      acceptLongDowntime: z.boolean().optional(),
    })
    .strict(),
  z.object({ action: z.literal("return") }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
  z.object({ action: z.literal("close") }).strict(),
]);

/** Carries out one step of a move on the new server. */
export async function manageIncomingMove(
  actor: PanelActor,
  id: string,
  submitted: unknown,
) {
  assertSuperAdmin(actor);
  const input = incomingStepSchema.parse(submitted);
  if (input.action === "begin") return beginMove(actor, id, input.matchCode);
  const item = await startedItem(id);
  if (input.action === "switch" && !input.acceptLongDowntime) {
    const move = (await listRootMoves()).incoming.find(
      (entry) => entry.id === id,
    );
    if ((move?.estimate ?? 0) > LONG_DOWNTIME_SECONDS)
      throw invalid(
        `The website will be offline for about ${formatSeconds(move!.estimate!)}. Confirm that first.`,
      );
  }
  const move = await run<IncomingRootMove>(
    actor,
    input.action === "copy"
      ? {
          operation: "copy",
          id,
          digest: input.digest,
          agreed: input.agreed,
        }
      : { operation: input.action, id },
  );
  if (input.action !== "check")
    await recordMove(
      actor,
      input.action,
      item.websites[0].domain,
      STEPS[input.action],
      { source: item.offer.origin },
    );
  return publicIncoming(item, move);
}

/** The last lines of the move's log, without anything secret. */
export async function readMoveLog(actor: PanelActor, id: string) {
  assertSuperAdmin(actor);
  await startedItem(id);
  return run<{ lines: string[] }>(actor, { operation: "log", id });
}

// ---- Old server -----------------------------------------------------------

/** The stored pairing of this exact website, not of an earlier one with its domain. */
const isFor = (item: StoredOutgoingMove, site: CloudPanelSite) =>
  item.domain === site.domain.toLowerCase() && item.siteId === site.id;

async function outgoingSites(actor: PanelActor, requestedDomain: string) {
  assertSuperAdmin(actor);
  const sites = await getCloudPanelClient().listSites(actor.cloudPanel);
  const site = sites.find(
    (entry) => entry.domain.toLowerCase() === requestedDomain.toLowerCase(),
  );
  if (!site) throw new AppError("SITE_NOT_FOUND", "Website not found.", 404);
  const domain = site.domain.toLowerCase();
  const parent = (await getSiteMeta(domain))?.parent;
  if (parent)
    throw invalid(
      `This is a project endpoint of ${parent}. Move that website instead; its endpoints go with it.`,
    );
  const endpoints = await getLinkedServiceMeta(domain);
  return {
    site,
    domain,
    /** The website, then its project endpoints. */
    members: [
      site,
      ...sites.filter((entry) => endpoints[entry.domain.toLowerCase()]),
    ],
  };
}

function publicOutgoing(
  item: StoredOutgoingMove | undefined,
  move: OutgoingRootMove | null,
): OutgoingMove | null {
  return item?.sentAt && item.hostKey
    ? {
        origin: item.origin,
        sentAt: item.sentAt,
        matchCode: matchCode({
          id: item.pairingId,
          targetKey: item.targetKey,
          targetSshKey: item.targetSshKey,
          sourceKey: item.publicKey,
          sourceHostKey: item.hostKey,
        }),
        move,
      }
    : null;
}

export async function getOutgoingMove(
  actor: PanelActor,
  requestedDomain: string,
) {
  const { site } = await outgoingSites(actor, requestedDomain);
  const item = (await moveStore.load()).outgoing.find((entry) =>
    isFor(entry, site),
  );
  if (!item?.sentAt) return null;
  const move = (await listRootMoves()).outgoing.find(
    (entry) => entry.id === item.pairingId,
  );
  return publicOutgoing(item, move ?? null);
}

/** Every website this server shares with another one, or that has left. */
export async function listOutgoingMoves(actor: PanelActor) {
  assertSuperAdmin(actor);
  const items = (await moveStore.load()).outgoing.filter((item) => item.sentAt);
  if (!items.length) return [];
  const moves = (await listRootMoves()).outgoing;
  return items.map((item) => ({
    domain: item.domain,
    ...publicOutgoing(
      item,
      moves.find((move) => move.id === item.pairingId) ?? null,
    )!,
  }));
}

function readCode(submitted: string) {
  const code = decodePairingCode(submitted);
  if (code.origin === ownOrigin())
    throw invalid(
      "This code was created on this same server. Create it on the new server.",
      400,
    );
  return code;
}

/** What the Super Admin is about to share, before anything is sent. */
export async function previewOutgoingMove(
  actor: PanelActor,
  requestedDomain: string,
  submittedCode: string,
): Promise<MovePreview> {
  const { members } = await outgoingSites(actor, requestedDomain);
  const code = readCode(submittedCode);
  const identity = await run<MoveIdentity>(actor, { operation: "identity" });
  return {
    origin: code.origin,
    websites: members.map((site) => site.domain),
    redis: identity.redis,
  };
}

/**
 * Tells the new server about the website, then lets that server copy it. The
 * new server gets access only after its panel accepted the signed offer.
 * Without a code, the same move is approved again for another seven days.
 */
export async function sendMoveOffer(
  actor: PanelActor,
  requestedDomain: string,
  input: { code?: string; redis?: number[] } = {},
) {
  const { site, domain, members } = await outgoingSites(actor, requestedDomain);
  const client = getCloudPanelClient();
  const source = ownOrigin();
  const code = input.code ? readCode(input.code) : undefined;
  const [identity, { serverIp }, users, labels, roots, meta, moves] =
    await Promise.all([
      run<MoveIdentity>(actor, { operation: "identity" }),
      getSystemStatus(),
      client.listUsers(actor.cloudPanel),
      getAllSiteLabels(),
      getSiteRootOverrides(),
      getAllSiteMeta(),
      listRootMoves(),
    ]);
  const open = moves.outgoing.find(
    (move) =>
      move.state !== "closed" &&
      members.some((member) =>
        move.domains.includes(member.domain.toLowerCase()),
      ),
  );
  if (open && (open.state !== "granted" || (code && code.id !== open.id)))
    throw invalid(
      open.state === "granted"
        ? "This website is already shared with another server. End that access first."
        : open.state === "moved"
          ? "This website has already moved. Move it on from the server it runs on now."
          : "This website is already being moved.",
    );
  const names = members.map((member) => member.domain.toLowerCase());
  const website: OfferedWebsite = {
    domain,
    ...(labels[domain]?.label ? { label: labels[domain].label } : {}),
    type: site.type ?? "static",
    panelVersion: packageJson.version,
    aliases: names.flatMap((name) => meta[name]?.aliases ?? []),
    websites: names.map((name) => ({
      domain: name,
      ...(meta[name]
        ? { number: meta[name].id, category: meta[name].category }
        : {}),
    })),
  };
  const parsed = websiteSchema.safeParse(website);
  if (!parsed.success)
    throw invalid(
      `This website cannot be described for a move (${parsed.error.issues[0]?.path.join(".") || "details"}).`,
    );
  // The key is saved before sending: if the answer is lost, a retry with the
  // same code still comes from the sender that the new server knows.
  const pairing = await moveStore.mutate((state) => {
    const current = state.outgoing.find((item) => isFor(item, site));
    if (!code && !current) throw notFound();
    const same =
      current &&
      (!code ||
        (current.pairingId === code.id && current.targetKey === code.publicKey));
    const next: StoredOutgoingMove = same
      ? current
      : {
          domain,
          siteId: site.id,
          pairingId: code!.id,
          origin: code!.origin,
          targetKey: code!.publicKey,
          targetSshKey: code!.sshKey,
          ...newMoveKey(),
          createdAt: Date.now(),
        };
    // The match code covers the host key, so it stays what was confirmed.
    if (next.hostKey && next.hostKey !== identity.hostKey)
      throw invalid(
        "The SSH host key of this server changed. End this move and start again.",
      );
    next.hostKey = identity.hostKey;
    if (input.redis) next.redis = input.redis;
    next.admins = users
      .filter(
        (user) =>
          user.panelRole === "admin" &&
          user.sites?.some((name) => names.includes(name.toLowerCase())),
      )
      .map((user) => user.username);
    state.outgoing = [
      ...state.outgoing.filter((item) => item.domain !== domain),
      next,
    ];
    return next;
  });
  const sentAt = Date.now();
  const payload = JSON.stringify({
    pairingId: pairing.pairingId,
    target: pairing.origin,
    source,
    targetSshKey: pairing.targetSshKey,
    sentAt,
    ssh: {
      address: serverIp,
      port: identity.port,
      hostKey: identity.hostKey,
    },
    website: parsed.data,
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
  const move = await run<OutgoingRootMove>(actor, {
    operation: "grant",
    id: pairing.pairingId,
    members: names.map((name) => ({
      domain: name,
      ...(roots[name] === undefined ? {} : { applicationRoot: roots[name] }),
    })),
    redis: pairing.redis ?? [],
    publicKey: pairing.targetSshKey,
    panel: await exportMoveRecords(domain, site.id, pairing.admins),
  });
  const saved = await moveStore.mutate((state) => {
    const item = state.outgoing.find(
      (entry) =>
        entry.pairingId === pairing.pairingId && entry.domain === domain,
    );
    if (item) item.sentAt = sentAt;
    return item;
  });
  await recordMove(
    actor,
    "shared",
    domain,
    `Gave ${pairing.origin} access to copy this website`,
    { destination: pairing.origin },
  );
  return publicOutgoing(saved, move);
}

/** Ends the new server's access. A website that moved goes on being forwarded. */
export async function endOutgoingMove(
  actor: PanelActor,
  requestedDomain: string,
) {
  const { site, domain } = await outgoingSites(actor, requestedDomain);
  const item = (await moveStore.load()).outgoing.find((entry) =>
    isFor(entry, site),
  );
  if (!item) throw notFound();
  const known = (await listRootMoves()).outgoing.find(
    (entry) => entry.id === item.pairingId,
  );
  const moved = known?.state === "moved";
  if (known && known.state !== "closed" && !(moved && !known.access))
    await run(actor, { operation: "source-close", id: item.pairingId });
  if (!moved) {
    // It came back a moment ago, and the scheduler did not look since.
    for (const [name, paused] of Object.entries(item.paused ?? {}))
      await resumeWebsiteWork(name, paused);
    await moveStore.mutate((state) => {
      state.outgoing = state.outgoing.filter(
        (entry) => entry.pairingId !== item.pairingId,
      );
    });
  }
  await recordMove(
    actor,
    "access_ended",
    domain,
    `Ended the access of ${item.origin} to this website`,
    { destination: item.origin },
  );
  return moved ? publicOutgoing(item, { ...known, access: false }) : null;
}

/**
 * Starts the old copy again without the new server, for when that server is
 * lost. The two copies are independent from then on.
 */
export async function restartOutgoingMove(
  actor: PanelActor,
  requestedDomain: string,
) {
  const { site, domain } = await outgoingSites(actor, requestedDomain);
  const item = (await moveStore.load()).outgoing.find((entry) =>
    isFor(entry, site),
  );
  if (!item) throw notFound();
  const move = await run<OutgoingRootMove>(actor, {
    operation: "source-return",
    id: item.pairingId,
  });
  await recordMove(
    actor,
    "restarted",
    domain,
    "Started this website here again after it had moved",
    { destination: item.origin },
  );
  return publicOutgoing(item, move);
}

export const outgoingStepSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("preview"), code: z.string().min(1).max(1000) })
    .strict(),
  z
    .object({
      action: z.literal("send"),
      /** Left out to approve the same server again. */
      code: z.string().min(1).max(1000).optional(),
      redis: z.array(z.number().int().min(0).max(1023)).max(64).optional(),
    })
    .strict(),
  z.object({ action: z.literal("restart") }).strict(),
]);

/** Carries out one step of a move on the old server. */
export async function manageOutgoingMove(
  actor: PanelActor,
  domain: string,
  submitted: unknown,
) {
  assertBrowser(actor);
  const input = outgoingStepSchema.parse(submitted);
  if (input.action === "preview")
    return previewOutgoingMove(actor, domain, input.code);
  if (input.action === "restart") return restartOutgoingMove(actor, domain);
  return sendMoveOffer(actor, domain, input);
}
