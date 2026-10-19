import { getMcpPublicUrls, type McpPublicUrls } from "@/server/mcp/public-url";
import { AppError } from "@/server/cloudpanel/errors";
import { getConfiguredPluginOrigin } from "./origin";

function requestHost(request: Request) {
  const rawHost = request.headers.get("host")?.trim() ?? "";
  if (!rawHost || rawHost.length > 255 || /[\s/@\\?#]/.test(rawHost))
    return null;
  try {
    const url = new URL(`https://${rawHost}`);
    if (
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

function pluginOrigin(request: Request) {
  const configured = getConfiguredPluginOrigin();
  if (configured) {
    const host = requestHost(request);
    if (host?.hostname.toLowerCase() === configured.hostname.toLowerCase()) {
      if (host.port && host.port !== "443")
        throw new Error(
          "Panelavo received a request for the plugin origin on a non-HTTPS port.",
        );
      const protocol =
        request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? "";
      if (protocol !== "https")
        throw new Error(
          "The Panelavo plugin is available only through its public HTTPS address.",
        );
      return configured.origin;
    }
  }
  return getMcpPublicUrls(request).origin;
}

export function pluginUrls(request: Request): McpPublicUrls {
  if (process.env.PANELAVO_PLUGIN_ENABLED !== "1")
    throw new AppError(
      "INVALID_REQUEST",
      "The hosted Panelavo plugin service is not enabled on this panel. A server administrator must set PANELAVO_PLUGIN_ENABLED=1 and reload Panelavo before the plugin can be downloaded or connected.",
      404,
    );
  const origin = pluginOrigin(request);
  return {
    origin,
    issuer: `${origin}/connect`,
    resource: `${origin}/connect/openai/mcp`,
    authorizationEndpoint: `${origin}/connect/authorize`,
    tokenEndpoint: `${origin}/connect/token`,
    registrationEndpoint: `${origin}/connect/register`,
    revocationEndpoint: `${origin}/connect/revoke`,
    resourceMetadataEndpoint: `${origin}/.well-known/oauth-protected-resource/connect/openai/mcp`,
  };
}

export const PLUGIN_COOKIE = "__Host-panelavo_plugin";
export const GROUP_LIFETIME = 30 * 24 * 60 * 60_000;
export const LOGIN_LIFETIME = 10 * 60_000;
