import type { Metadata } from "next";
import { AiReports } from "@/components/mcp/ai-reports";
import { McpSetupGuide } from "@/components/mcp/mcp-setup-guide";
import { PageHeader } from "@/components/ui/page-header";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { listSavedReports } from "@/server/feedback/store";
import { listMcpConnections } from "@/server/mcp/oauth";

export const metadata: Metadata = { title: "AI access" };
export const dynamic = "force-dynamic";

export default async function AiAccessPage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  const connections = await listMcpConnections(
    session.user.id,
    session.user.username,
  );

  const reports =
    session.user.panelRole === "super-admin" ? await listSavedReports() : null;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <PageHeader
        title="AI access"
        description="Connect an AI assistant to the websites you can access. It works with the same permissions you have here."
      />
      <McpSetupGuide user={session.user} initialConnections={connections} />
      {reports ? <AiReports reports={reports} /> : null}
    </div>
  );
}
