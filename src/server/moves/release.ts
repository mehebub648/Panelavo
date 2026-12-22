import { forgetDeletedSite } from "@/server/sites/site-cleanup";
import {
  getLinkedServiceMeta,
  getSiteMeta,
  removeSiteMeta,
} from "@/server/sites/site-meta";
import {
  moveStore,
  type ReceivedWebsite,
  type StoredIncomingMove,
} from "./store";

/** Gives back numbers and addresses that were only reserved for a copy. */
export async function releaseReservation(websites: ReceivedWebsite[]) {
  for (const { domain, number } of websites) {
    if (number === undefined) continue;
    const meta = await getSiteMeta(domain);
    if (meta?.id === number && !meta.aliases.length && !meta.parent)
      await removeSiteMeta(domain);
  }
}

/** Forgets what this panel stored about a copy that root has removed. */
export async function releaseWebsites(item: StoredIncomingMove) {
  if (!item.websites || item.released) return;
  if (item.imported)
    for (const { domain } of item.websites) {
      // Project endpoints without a website of their own only reserved a port.
      for (const [name, meta] of Object.entries(
        await getLinkedServiceMeta(domain),
      ))
        if (meta.pending) await removeSiteMeta(name);
      await forgetDeletedSite(domain);
    }
  else await releaseReservation(item.websites);
  await moveStore.mutate((state) => {
    const entry = state.incoming.find((candidate) => candidate.id === item.id);
    if (entry) entry.released = true;
  });
}
