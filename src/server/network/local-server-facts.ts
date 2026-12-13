import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import type { ServerInfo } from "@/types/cloudpanel";

/**
 * The hardware and OS facts the bridge's server-info reports, read directly
 * by the panel process (they are the same host and need no root), so the
 * Information page can render them while the slow software and maintenance
 * inventory still loads.
 */
export async function localServerFacts(): Promise<
  Omit<ServerInfo, "software" | "maintenance">
> {
  const [release, disk] = await Promise.all([
    readFile("/etc/os-release", "utf8").catch(() => ""),
    statfs("/").catch(() => null),
  ]);
  const pretty = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(release)?.[1];
  const ipv4 = Object.values(os.networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find((address) => address.family === "IPv4" && !address.internal);
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    os: pretty || os.type(),
    kernel: os.release(),
    arch: os.machine(),
    ip: ipv4?.address ?? "",
    uptimeSeconds: Math.floor(os.uptime()),
    cpuModel: cpus[0]?.model.trim() || "unknown",
    cpuCores: Math.max(1, os.availableParallelism?.() ?? cpus.length),
    memoryTotalBytes: os.totalmem(),
    diskTotalBytes: disk ? disk.blocks * disk.bsize : 0,
  };
}
