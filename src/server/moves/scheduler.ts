import {
  listRootMoves,
  readMovedPanelRecords,
  updateRootMove,
} from "@/server/cloudpanel/live-client";
import { formatSeconds } from "@/lib/site-moves";
import { getSystemStatus } from "@/server/network/system-status";
import { sendNotification } from "@/server/notifications/send";
import { getAllSiteMeta } from "@/server/sites/site-meta";
import type { IncomingRootMove, OutgoingRootMove } from "@/types/site-moves";
import {
  exportMoveRecords,
  importMoveRecords,
  pauseWebsiteWork,
  resumeWebsiteWork,
} from "./records";
import { releaseWebsites } from "./release";
import {
  moveStore,
  type PausedWork,
  type StoredIncomingMove,
  type StoredOutgoingMove,
} from "./store";

const INTERVAL_MS = 15_000;
type State = {
  timer?: NodeJS.Timeout;
  running: boolean;
  /** What was last sent to root for each open move, to send only changes. */
  sent: Map<string, string>;
};
const state: State = ((
  globalThis as typeof globalThis & { __panelMoveScheduler?: State }
).__panelMoveScheduler ??= { running: false, sent: new Map() });

async function updateIncoming(
  id: string,
  change: (item: StoredIncomingMove) => void,
) {
  await moveStore.mutate((value) => {
    const item = value.incoming.find((entry) => entry.id === id);
    if (item) change(item);
  });
}

/** Saves the old panel's records once the website runs here. */
async function importRecords(item: StoredIncomingMove, move: IncomingRootMove) {
  const records = await readMovedPanelRecords(move.id);
  const [{ serverIp, baseDomain }, meta] = await Promise.all([
    getSystemStatus(),
    getAllSiteMeta(),
  ]);
  const { problems, again } = await importMoveRecords(
    records,
    move.websites.flatMap((website) => {
      const known = item.websites?.find(
        (entry) => entry.oldDomain === website.oldDomain,
      );
      return known && website.siteId
        ? [{ ...known, siteId: website.siteId, ports: website.ports }]
        : [];
    }),
    {
      serverIp,
      baseDomain,
      usedPorts: Object.values(meta).flatMap((entry) =>
        entry.targetPort ? [entry.targetPort] : [],
      ),
      panelUsers: (move.summary?.panelUsers ?? []).map((user) => user.userName),
    },
  );
  await updateIncoming(item.id, (entry) => {
    entry.imported = true;
    delete entry.paused;
  });
  await updateRootMove({
    operation: "panel-imported",
    id: move.id,
    problems,
    again,
  });
}

async function notify(item: StoredIncomingMove, move: IncomingRootMove) {
  const domain = move.websites[0]?.domain ?? item.offer?.website.domain;
  if (!domain || move.busy) return;
  const message =
    move.state === "moved"
      ? {
          title: `${domain} moved to this server`,
          message: `The website runs here now.${move.offline === null ? "" : ` It was offline for ${formatSeconds(move.offline)}.`} Change its DNS records under Receive a website, then finish the move.`,
          severity: "info" as const,
          event: "site-moves.moved",
        }
      : move.error
        ? {
            title: `Moving ${domain} needs attention`,
            message: move.error,
            severity: "warning" as const,
            event: "site-moves.failed",
          }
        : move.state === "ready"
          ? {
              title: `${domain} is ready to switch`,
              message:
                "All files and databases are copied. The website still runs on the old server until you switch it.",
              severity: "info" as const,
              event: "site-moves.ready",
            }
          : null;
  const key = message ? `${message.event}:${move.error ?? ""}` : undefined;
  if (item.notified === key) return;
  await updateIncoming(item.id, (entry) => {
    entry.notified = key;
  });
  if (message) await sendNotification({ ...message, site: domain });
}

async function tendIncoming(item: StoredIncomingMove, move: IncomingRootMove) {
  if (move.state === "cancelled") {
    await releaseWebsites(item);
    return;
  }
  if (move.panelReady && !move.imported) await importRecords(item, move);
  // The website went back: its copy here must not run any scheduled work. A
  // return that was refused before it stopped anything changes nothing.
  const left =
    move.state === "ready" || (move.state === "returning" && move.leaving);
  if (item.imported && !item.paused && left) {
    for (const { domain } of item.websites ?? []) await pauseWebsiteWork(domain);
    await updateIncoming(item.id, (entry) => {
      entry.paused = true;
    });
  }
  await notify(item, move);
}

async function tendOutgoing(item: StoredOutgoingMove, move: OutgoingRootMove) {
  const change = (next: (entry: StoredOutgoingMove) => void) =>
    moveStore.mutate((value) => {
      const entry = value.outgoing.find(
        (candidate) => candidate.pairingId === item.pairingId,
      );
      if (entry) next(entry);
    });
  if (move.state === "moved" && !item.paused) {
    const paused: Record<string, PausedWork> = {};
    for (const domain of move.domains)
      paused[domain] = await pauseWebsiteWork(domain);
    await change((entry) => {
      entry.paused = paused;
    });
    if (!move.settled)
      await updateRootMove({ operation: "panel-settled", id: move.id });
    return;
  }
  if (["granted", "closed"].includes(move.state) && item.paused) {
    for (const [domain, paused] of Object.entries(item.paused))
      await resumeWebsiteWork(domain, paused);
    await change((entry) => {
      delete entry.paused;
    });
  }
  // The new server reads these records right after the switch.
  if (move.state === "granted" && move.access) {
    const panel = await exportMoveRecords(item.domain, item.siteId, item.admins);
    const text = JSON.stringify(panel);
    if (state.sent.get(move.id) === text) return;
    await updateRootMove({ operation: "panel-refresh", id: move.id, panel });
    state.sent.set(move.id, text);
  }
}

/** One look at every open move; does nothing while there is none. */
export async function tendSiteMoves() {
  if (state.running) return;
  state.running = true;
  try {
    const { incoming, outgoing } = await moveStore.load();
    const received = incoming.filter((item) => item.websites && !item.released);
    const shared = outgoing.filter((item) => item.sentAt);
    if (!received.length && !shared.length) return;
    const moves = await listRootMoves();
    const attempt = async (id: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        console.error(`Could not update the website move ${id}:`, error);
      }
    };
    for (const item of received) {
      const move = moves.incoming.find((entry) => entry.id === item.id);
      if (move) await attempt(item.id, () => tendIncoming(item, move));
    }
    for (const item of shared) {
      const move = moves.outgoing.find((entry) => entry.id === item.pairingId);
      if (move) await attempt(item.pairingId, () => tendOutgoing(item, move));
    }
  } finally {
    state.running = false;
  }
}

export function ensureMoveScheduler() {
  if (state.timer) return;
  state.timer = setInterval(
    () => void tendSiteMoves().catch(() => undefined),
    INTERVAL_MS,
  );
  state.timer.unref?.();
  void tendSiteMoves().catch(() => undefined);
}
