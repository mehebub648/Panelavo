import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "@/server/cloudpanel/errors";
import { isPublicFleetAddress } from "@/server/fleet/network";
import { getServerPublicIp } from "@/server/network/server-ip";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { getOrCreateInstallationId } from "./store";

async function currentVersion() {
  const manifest = JSON.parse(
    await readFile(join(process.cwd(), "package.json"), "utf8"),
  ) as { version?: unknown };
  if (typeof manifest.version !== "string")
    throw new AppError(
      "INTERNAL_ERROR",
      "The Panelavo version is unavailable.",
      503,
    );
  return manifest.version;
}

export async function getInstallationIdentity() {
  const domain = getPanelPublicDomain();
  if (!domain)
    throw new AppError(
      "INTERNAL_ERROR",
      "This server has no verified public Panelavo address.",
      503,
    );
  const [serverId, publicIp, version] = await Promise.all([
    getOrCreateInstallationId(),
    getServerPublicIp(),
    currentVersion(),
  ]);
  if (!isPublicFleetAddress(publicIp))
    throw new AppError(
      "INTERNAL_ERROR",
      "This server has no public IP address.",
      503,
    );
  return {
    serverId,
    publicIp,
    version,
    panelOrigin: `https://${domain}`,
    accessPolicyProtocol: 1,
  };
}
