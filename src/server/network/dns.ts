import { setDefaultResultOrder } from "node:dns";
import { Resolver } from "node:dns/promises";

setDefaultResultOrder("ipv4first");

const fastResolver = new Resolver();
fastResolver.setServers(["1.1.1.1", "1.0.0.1", "8.8.8.8"]);

export type DnsStatus = {
  name: string;
  ip: string | null;
  ips: string[];
  pointed: boolean;
  publicResolved?: boolean;
  managed?: boolean;
  originVerified?: boolean;
  proxied?: boolean;
  chain?: string[];
  providerError?: string;
};

function withTimeout<T>(promise: Promise<T>, ms = 4000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error("DNS lookup timed out")), ms),
    ),
  ]);
}

export function systemWildcardDomain(serverIp: string, baseDomain: string) {
  return `*.${serverIp}.${baseDomain}`.toLowerCase();
}

/** The public IPv6 addresses of a name; empty when it has none. */
export async function resolveIpv6(name: string): Promise<string[]> {
  try {
    return await withTimeout(fastResolver.resolve6(name));
  } catch {
    return [];
  }
}

export async function resolveDnsStatus(
  names: string[],
  serverIp: string,
): Promise<DnsStatus[]> {
  return Promise.all(
    names.map(async (name) => {
      try {
        const ips = await withTimeout(fastResolver.resolve4(name));
        return { name, ip: ips[0] ?? null, ips, pointed: ips.includes(serverIp) };
      } catch {
        return { name, ip: null, ips: [], pointed: false };
      }
    }),
  );
}
