import type { Metadata } from "next";
import { headers } from "next/headers";
import { AiReports } from "@/components/mcp/ai-reports";
import { McpSetupGuide } from "@/components/mcp/mcp-setup-guide";
import { PageHeader } from "@/components/ui/page-header";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { listSavedReports } from "@/server/feedback/store";
import { listMcpConnections } from "@/server/mcp/oauth";
import { getMcpPublicUrlsFromHeaders } from "@/server/mcp/public-url";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

export const metadata: Metadata = { title: "AI access" };
export const dynamic = "force-dynamic";

/** The exact address sign-in is bound to; the browser's own origin otherwise. */
async function mcpAddress() {
  const requestHeaders = await headers();
  try {
    return getMcpPublicUrlsFromHeaders(requestHeaders).resource;
  } catch {
    return undefined;
  }
}

export default async function AiAccessPage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  const connections = await listMcpConnections(
    session.user.id,
    session.user.username,
  );

  const mcpUrl = await mcpAddress();
  // Same link as Settings: adds this server to the user's Panelavo account.
  const panelDomain = getPanelPublicDomain();
  const accountConnectUrl = new URL("/connect", "https://panelavo.cloud");
  if (panelDomain)
    accountConnectUrl.searchParams.set("server", `https://${panelDomain}`);
  const reports =
    session.user.panelRole === "super-admin" ? await listSavedReports() : null;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <PageHeader
        title="AI access"
        description="Connect an AI assistant through your Panelavo account. On this server it works with the same permissions you have here."
      />
      <McpSetupGuide
        user={session.user}
        initialConnections={connections}
        mcpUrl={mcpUrl}
        accountConnectUrl={accountConnectUrl.toString()}
      />
      {reports ? <AiReports reports={reports} /> : null}
    </div>
  );
}
