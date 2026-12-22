import type { PanelActor } from "@/server/auth/site-access";
import { getNameRecords, getZones } from "@/server/cloudflare/store";
import { listRootMoves } from "@/server/cloudpanel/live-client";
import { AppError } from "@/server/cloudpanel/errors";
import { moveStore } from "./store";

/** A name made from a server's own address, which can never lead elsewhere. */
export const isGeneratedName = (name: string, serverIp: string) =>
  name.includes(`.${serverIp}.`) ||
  name.includes(`.${serverIp.replaceAll(".", "-")}.`);

/**
 * Whether the website moved to another server and only its stopped copy is
 * left. Refuses while a connected Cloudflare account still sends visitors
 * here: behind Cloudflare's proxy the public address does not show that, so
 * root's own check cannot see it.
 */
export async function checkOldCopy(
  actor: PanelActor,
  domain: string,
  aliases: string[],
  serverIp: () => Promise<string>,
) {
  if (!(await moveStore.load()).outgoing.some((item) => item.sentAt))
    return false;
  const move = (await listRootMoves()).outgoing.find(
    (entry) =>
      entry.state === "moved" && entry.domains.includes(domain.toLowerCase()),
  );
  if (!move) return false;
  const address = await serverIp();
  const { zones } = await getZones(actor.user.id).catch(() => ({ zones: [] }));
  for (const name of new Set([domain, ...aliases, ...move.names])) {
    if (name.includes("*") || isGeneratedName(name, address)) continue;
    const zone = zones
      .filter((item) => name === item.name || name.endsWith(`.${item.name}`))
      .sort((left, right) => right.name.length - left.name.length)[0];
    if (!zone) continue;
    const records = await getNameRecords(
      actor.user.id,
      zone.credentialId,
      zone.id,
      name,
    ).catch(() => []);
    if (records.some((record) => record.type === "A" && record.content === address))
      throw new AppError(
        "INVALID_REQUEST",
        `The Cloudflare record of ${name} still points to this server, which sends its visitors on to the new one. Point it to ${move.newAddress ?? "the new server"} first, then delete this copy.`,
        409,
      );
  }
  return true;
}
