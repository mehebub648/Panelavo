import { MCP_SERVER_ADMIN_SCOPE } from "@/server/mcp/scopes";
import type { PanelRole } from "@/types/cloudpanel";

export const SERVER_ADMIN_CONSENT_DETAILS = [
  "Manage Panelavo users, panel settings, updates, VPN access, and audit records.",
  "Request Account SSH enrollment. Installing an SSH key requires a separate approval for the selected Unix account.",
  "Passwords and MFA stay in Panelavo's native browser screens.",
] as const;

/**
 * Super Admins connecting an app directly may add administration. Other
 * Panelavo services request it themselves and verify the exact scope they get.
 */
export function offersServerAdministration(
  role: PanelRole | undefined,
  scope: string,
  redirectUri: string,
) {
  const host = new URL(redirectUri).hostname;
  return (
    role === "super-admin" &&
    !requestsServerAdministration(scope) &&
    host !== "panelavo.cloud" &&
    !redirectUri.endsWith("/connect/callback")
  );
}

export function requestsServerAdministration(scope: string) {
  return scope.split(/\s+/u).includes(MCP_SERVER_ADMIN_SCOPE);
}
