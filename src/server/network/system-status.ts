import { randomBytes } from "node:crypto";
import { resolveDnsStatus, systemWildcardDomain } from "@/server/network/dns";
import { getServerPublicIp } from "@/server/network/server-ip";
import { getPanelSettings } from "@/server/settings/store";
import type { AddressMode } from "@/server/settings/store";

// Generated-site creation requires a resolving installation address.
// Existing management stays available with diagnostics during DNS failure.

export type SystemStatus = {
  baseDomain: string;
  addressMode: AddressMode;
  serverIp: string;
  wildcardDomain: string; // *.<ip>.<base>
  probeName: string; // the (random) label used for the readiness check
  ready: boolean;
  pointed: boolean; // wildcard resolves to serverIp
  resolvedIps: string[];
  reason: string; // human explanation when not ready ("" when ready)
};

// Probing a wildcard with a fixed label risks a stale *negative* DNS cache
// entry (from a lookup made before the record existed) making a working
// wildcard look broken. A fresh random label is never negatively cached, so it
// reflects the true current state.
function randomProbe(serverIp: string, baseDomain: string) {
  return `probe-${randomBytes(6).toString("hex")}.${serverIp}.${baseDomain}`.toLowerCase();
}

const READY_TTL_MS = 10 * 60_000;
const NOT_READY_TTL_MS = 30_000;
// Shared by both Next.js module copies, so an invalidation reaches both.
const statusState = ((
  globalThis as typeof globalThis & {
    __panelSystemStatus?: {
      pending?: Promise<SystemStatus>;
      generation: number;
      cached: { status: SystemStatus; at: number } | null;
    };
  }
).__panelSystemStatus ??= { generation: 0, cached: null });

export function invalidateSystemStatus() {
  statusState.generation++;
  statusState.pending = undefined;
  statusState.cached = null;
}

export async function getSystemStatus(
  options: { refresh?: boolean } = {},
): Promise<SystemStatus> {
  if (!options.refresh && statusState.cached) {
    const ttl = statusState.cached.status.ready
      ? READY_TTL_MS
      : NOT_READY_TTL_MS;
    if (Date.now() - statusState.cached.at < ttl)
      return statusState.cached.status;
  }

  if (statusState.pending) return statusState.pending;
  const currentGeneration = statusState.generation;
  const work = loadSystemStatus()
    .then((status) => {
      if (statusState.generation === currentGeneration)
        statusState.cached = { status, at: Date.now() };
      return status;
    })
    .finally(() => {
      if (statusState.pending === work) statusState.pending = undefined;
    });
  statusState.pending = work;
  return work;
}

async function loadSystemStatus(): Promise<SystemStatus> {
  const settings = await getPanelSettings();
  const baseDomain = settings.baseDomain;
  const addressMode = settings.addressMode;
  const serverIp = await getServerPublicIp();
  const wildcardDomain =
    baseDomain && serverIp ? systemWildcardDomain(serverIp, baseDomain) : "";
  const probeName =
    baseDomain && serverIp
      ? addressMode === "sslip"
        ? `panel.${serverIp}.sslip.io`
        : randomProbe(serverIp, baseDomain)
      : "";

  let pointed = false;
  let resolvedIps: string[] = [];
  if (probeName) {
    const [status] = await resolveDnsStatus([probeName], serverIp);
    pointed = status.pointed;
    resolvedIps = status.ips;
  }

  const ready = Boolean(baseDomain) && pointed;
  const reason = !baseDomain
    ? "No base domain is configured yet."
    : !serverIp
      ? "The server's public IP address could not be determined."
      : !pointed
        ? addressMode === "sslip"
          ? `The sslip.io hostname ${probeName} is not resolving to this server (${serverIp}) yet.`
          : `The wildcard ${wildcardDomain} is not resolving to this server (${serverIp}) yet.`
        : "";

  const status: SystemStatus = {
    baseDomain,
    addressMode,
    serverIp,
    wildcardDomain,
    probeName,
    ready,
    pointed,
    resolvedIps,
    reason,
  };
  return status;
}
