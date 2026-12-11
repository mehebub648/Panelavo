import { BlockList, isIP } from "node:net";
import maxmind from "maxmind";

const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
  ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
]) reserved.addSubnet(address, prefix, "ipv4");
reserved.addSubnet("2001:db8::", 32, "ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

export function isPublicIp(value) {
  if (typeof value !== "string" || value.length > 45 || value.includes("%")) return false;
  const family = isIP(value);
  if (family === 4) return !reserved.check(value, "ipv4");
  return family === 6 && globalIpv6.check(value, "ipv6") && !reserved.check(value, "ipv6");
}

export function formatRegion(record) {
  const parts = [record?.city?.names?.en, record?.subdivisions?.[0]?.names?.en, record?.country?.names?.en];
  const names = [...new Set(parts.filter((part) => typeof part === "string" && part.trim()).map((part) => part.trim().slice(0, 100)))];
  return names.length ? names.join(", ").slice(0, 240) : null;
}

export async function createRegionLookup(path) {
  let reader;
  try {
    reader = await maxmind.open(path, { cache: { max: 1000 } });
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("The local region database is unavailable.");
    return () => null;
  }
  return (ip) => {
    if (!isPublicIp(ip)) return null;
    try { return formatRegion(reader.get(ip)); } catch { return null; }
  };
}
