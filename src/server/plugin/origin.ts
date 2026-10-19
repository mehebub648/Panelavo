import { isIP } from "node:net";

export function getConfiguredPluginOrigin() {
  const configured = process.env.PANELAVO_PLUGIN_ORIGIN?.trim();
  if (!configured) return null;

  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error(
      "PANELAVO_PLUGIN_ORIGIN must be a public HTTPS origin without a path.",
    );
  }

  const hostname = url.hostname.toLowerCase();
  const labels = hostname.split(".");
  const publicHostname =
    hostname.includes(".") &&
    !hostname.endsWith(".") &&
    !hostname.endsWith(".local") &&
    !hostname.endsWith(".localhost") &&
    isIP(hostname) === 0 &&
    labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
    );
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443") ||
    !publicHostname
  )
    throw new Error(
      "PANELAVO_PLUGIN_ORIGIN must be a public HTTPS origin without credentials, a path, query, fragment, or non-HTTPS port.",
    );

  return url;
}
