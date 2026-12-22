import { z } from "zod";
import type { PanelActor } from "@/server/auth/site-access";
import {
  getNameRecords,
  getZones,
  mutateRecord,
  type CloudflareRecord,
} from "@/server/cloudflare/store";
import { AppError } from "@/server/cloudpanel/errors";
import { resolveDnsStatus, resolveIpv6 } from "@/server/network/dns";
import { getIncomingMove, recordMove } from "./service";

// After the switch the old server forwards every visitor, so nothing is
// urgent. The website only stops depending on that server once its names point
// to the new one.

export type MoveDnsName = {
  name: string;
  /** "proxied": a proxy such as Cloudflare answers, so its record decides. */
  state: "done" | "old" | "other" | "missing" | "proxied";
  /** The A record, or where the name leads publicly. */
  current: string[];
  /** IPv6 addresses of the name; Panelavo websites are served over IPv4. */
  ipv6: string[];
  /** Whether this panel can change the record through Cloudflare. */
  managed: boolean;
  /** Why the record has to be changed by hand. */
  problem?: string;
};
export type MoveDns = {
  /** Where the names must point now. */
  address: string;
  /** The website went back, so the names must point to the old server. */
  back: boolean;
  names: MoveDnsName[];
};

export const pointMoveDnsSchema = z
  .object({
    name: z.string().min(1).max(253),
    /** Replace records that lead somewhere other than the server it left. */
    replace: z.boolean().default(false),
    /** Remove IPv6 records, which would go on leading elsewhere. */
    removeIpv6: z.boolean().default(false),
  })
  .strict();

const plain = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");
const conflict = (message: string) =>
  new AppError("INVALID_REQUEST", message, 409);

async function moveTarget(actor: PanelActor, id: string) {
  const { move, offer } = await getIncomingMove(actor, id);
  const back = Boolean(move && move.state !== "moved" && move.returnedAt);
  const address = back ? move?.oldAddress : move?.address;
  const from = back ? move?.address : move?.oldAddress;
  if (
    !move ||
    !offer ||
    !address ||
    !from ||
    !(back || ["moved", "closed"].includes(move.state))
  )
    throw conflict("The website has not moved yet.");
  // Addresses made from a server's IP always lead to that server.
  const names = [
    ...new Set([
      ...(move.summary?.names ?? []).map(plain),
      ...move.websites.map((website) =>
        plain(back ? website.oldDomain : website.domain),
      ),
    ]),
  ].filter(
    (name) =>
      !name.includes("*") &&
      !name.includes(`.${move.oldAddress}.`) &&
      !name.includes(`.${move.address}.`),
  );
  return { address, from, back, names, domain: move.websites[0]?.domain ?? "" };
}

type Zone = Awaited<ReturnType<typeof getZones>>["zones"][number];

function zoneOf(zones: Zone[], name: string) {
  return zones
    .filter((zone) => name === zone.name || name.endsWith(`.${zone.name}`))
    .sort((left, right) => right.name.length - left.name.length)[0];
}

const ofType = (records: CloudflareRecord[], type: string) =>
  records.filter((record) => record.type.toUpperCase() === type);

export async function getMoveDns(
  actor: PanelActor,
  id: string,
): Promise<MoveDns> {
  const { address, from, back, names } = await moveTarget(actor, id);
  const [zones, statuses] = await Promise.all([
    getZones(actor.user.id)
      .then((result) => result.zones)
      .catch(() => [] as Zone[]),
    resolveDnsStatus(names, address),
  ]);
  const list = await Promise.all(
    names.map(async (name, index): Promise<MoveDnsName> => {
      const status = statuses[index];
      const zone = zoneOf(zones, name);
      const records = zone
        ? await getNameRecords(
            actor.user.id,
            zone.credentialId,
            zone.id,
            name,
          ).catch(() => null)
        : null;
      if (!records?.length) {
        const ipv6 = await resolveIpv6(name);
        const state = status.ips.includes(address)
          ? "done"
          : status.ips.includes(from)
            ? "old"
            : status.ips.length
              ? "other"
              : "missing";
        return { name, state, current: status.ips, ipv6, managed: false };
      }
      const cname = ofType(records, "CNAME")[0];
      const a = ofType(records, "A");
      const ipv6 = ofType(records, "AAAA").map((record) => record.content);
      if (cname)
        return {
          name,
          // A name that follows another one is right as soon as that one is.
          state: status.ips.includes(address)
            ? "done"
            : cname.proxied
              ? "proxied"
              : status.ips.includes(from)
                ? "old"
                : status.ips.length
                  ? "other"
                  : "missing",
          current: [cname.content],
          ipv6,
          managed: false,
          problem: `It follows ${cname.content}. It is right once that name points to ${address}.`,
        };
      const contents = a.map((record) => record.content);
      return {
        name,
        state: !a.length
          ? "missing"
          : contents.every((content) => content === address)
            ? "done"
            : contents.every((content) => content === from)
              ? "old"
              : "other",
        current: contents,
        ipv6,
        managed: true,
      };
    }),
  );
  return { address, back, names: list };
}

/** Points one name of a moved website to the server it runs on now. */
export async function pointMoveDns(
  actor: PanelActor,
  id: string,
  submitted: unknown,
) {
  const input = pointMoveDnsSchema.parse(submitted);
  const { address, from, names, domain } = await moveTarget(actor, id);
  const name = plain(input.name);
  if (!names.includes(name))
    throw conflict("This address is not part of the website that moved.");
  const { zones } = await getZones(actor.user.id);
  const zone = zoneOf(zones, name);
  if (!zone)
    throw conflict(
      `No connected Cloudflare zone holds ${name}. Set its A record to ${address} at your DNS provider.`,
    );
  const records = await getNameRecords(
    actor.user.id,
    zone.credentialId,
    zone.id,
    name,
  );
  const cname = ofType(records, "CNAME")[0];
  if (cname)
    throw conflict(
      `${name} follows ${cname.content}. Point that name to ${address} instead.`,
    );
  const a = ofType(records, "A");
  const ipv6 = ofType(records, "AAAA");
  const foreign = a.filter(
    (record) => record.content !== from && record.content !== address,
  );
  if (foreign.length && !input.replace)
    throw conflict(
      `${name} points to ${foreign.map((record) => record.content).join(", ")}, which is neither the old nor the new server. Confirm that it should be replaced.`,
    );
  if (ipv6.length && !input.removeIpv6)
    throw conflict(
      `${name} also has the IPv6 address ${ipv6.map((record) => record.content).join(", ")}. Confirm that it should be removed, or visitors with IPv6 will not reach this server.`,
    );
  const change = (action: string, record: CloudflareRecord) =>
    mutateRecord(actor.user.id, zone.credentialId, zone.id, {
      action,
      id: record.id,
      // Its proxy setting and lifetime stay as they were.
      ...(action === "delete"
        ? {}
        : {
            record: {
              type: "A",
              name,
              content: address,
              ttl: record.ttl,
              proxied: record.proxied,
            },
          }),
    });
  const correct = a.find((record) => record.content === address);
  const [first] = a;
  if (!correct) {
    if (first) await change("update", first);
    else
      await mutateRecord(actor.user.id, zone.credentialId, zone.id, {
        action: "create",
        record: { type: "A", name, content: address, ttl: 1, proxied: false },
      });
  }
  // Only after the right record exists, so the name never leads nowhere.
  for (const record of [...a, ...ipv6])
    if (record !== correct && (correct || record !== first))
      await change("delete", record);
  await recordMove(
    actor,
    "dns_changed",
    domain,
    `Pointed the DNS of ${name} to ${address}`,
    { name, address },
  );
  return getMoveDns(actor, id);
}
