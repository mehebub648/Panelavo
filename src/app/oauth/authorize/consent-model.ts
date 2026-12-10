import { MCP_SERVER_ADMIN_SCOPE } from "@/server/mcp/scopes";

export const SERVER_ADMIN_CONSENT_DETAILS = [
  "Manage Panelavo users, panel settings, updates, VPN access, and audit records.",
  "Request Account SSH enrollment. Installing an SSH key requires a separate approval for the selected Unix account.",
  "Passwords and MFA stay in Panelavo's native browser screens.",
] as const;

export function requestsServerAdministration(scope: string) {
  return scope.split(/\s+/u).includes(MCP_SERVER_ADMIN_SCOPE);
}
