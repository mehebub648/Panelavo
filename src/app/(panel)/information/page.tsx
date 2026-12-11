import { notFound } from "next/navigation";
import { ServerInformationView } from "@/components/server/server-information-view";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { completeServerInformation } from "@/server/network/server-information";
import { PageHeader } from "@/components/ui/page-header";

export const dynamic = "force-dynamic";

export default async function InformationPage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  if (!["super-admin", "manager"].includes(session.user.panelRole ?? ""))
    notFound();
  const info = completeServerInformation(
    await getCloudPanelClient().getServerInfo(session.record.cloudPanel),
  );

  return (
    <div className="w-full space-y-5">
      <PageHeader
        title="Server information"
        description="Network, hardware, operating system, maintenance, and installed software on this server."
      />
      <ServerInformationView info={info} />
    </div>
  );
}
