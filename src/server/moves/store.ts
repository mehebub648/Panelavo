import { encryptedJsonStore } from "@/server/storage/encrypted-json-store";
import type { SiteType } from "@/types/cloudpanel";

type KeyPair = { publicKey: string; privateKey: string };

/** What the old server tells about the website before the servers connect. */
export type OfferedWebsite = {
  domain: string;
  label?: string;
  type: SiteType;
  panelVersion: string;
  /** Its other public addresses. */
  aliases: string[];
  /** The website, then its project endpoints, with their Panelavo numbers. */
  websites: { domain: string; number?: number; category?: string }[];
};

/** Where a website of the move lives on the new server. */
export type ReceivedWebsite = {
  oldDomain: string;
  domain: string;
  number?: number;
  category?: string;
};

export type StoredIncomingMove = KeyPair & {
  id: string;
  /** Public half of the key root uses to connect to the old server. */
  sshKey: string;
  createdAt: number;
  expiresAt: number;
  createdBy: string;
  offer?: {
    origin: string;
    publicKey: string;
    sentAt: number;
    receivedAt: number;
    ssh: { address: string; port: number; hostKey: string };
    website: OfferedWebsite;
  };
  /** Set once the Super Admin confirmed the match code. */
  websites?: ReceivedWebsite[];
  /** The old panel's records were saved here. */
  imported?: boolean;
  /** Schedules were turned off again, because the website went back. */
  paused?: boolean;
  /** The copy is gone, and so is everything stored about it. */
  released?: boolean;
  /** Last state a notification was sent for. */
  notified?: string;
};

/** Scheduled work that was on before the website left this server. */
export type PausedWork = { backups?: true; uptime?: true };

export type StoredOutgoingMove = KeyPair & {
  domain: string;
  siteId: string;
  pairingId: string;
  origin: string;
  targetKey: string;
  targetSshKey: string;
  createdAt: number;
  sentAt?: number;
  hostKey?: string;
  redis?: number[];
  /** Users of this website who could create websites here. */
  admins?: string[];
  paused?: Record<string, PausedWork>;
};

// Each server keeps its own private key here; it signs what the panels send.
export const moveStore = encryptedJsonStore<{
  incoming: StoredIncomingMove[];
  outgoing: StoredOutgoingMove[];
}>("site-moves.enc", () => ({ incoming: [], outgoing: [] }));

/** Forgets moves to other servers of a website that was deleted here. */
export async function forgetSiteMoves(domain: string) {
  const key = domain.toLowerCase();
  if (!(await moveStore.load()).outgoing.some((item) => item.domain === key))
    return;
  await moveStore.mutate((state) => {
    state.outgoing = state.outgoing.filter((item) => item.domain !== key);
  });
}
