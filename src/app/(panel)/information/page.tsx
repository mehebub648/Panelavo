import { Suspense } from "react";
import { notFound } from "next/navigation";
import {
  InstalledSoftware,
  ServerDetails,
  ServerInventoryLoading,
  ServerMaintenance,
} from "@/components/server/server-information-view";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { getCloudPanelClient } from "@/server/cloudpanel";
import type { CloudPanelSession } from "@/types/cloudpanel";
import { localServerFacts } from "@/server/network/local-server-facts";
import { completeServerInformation } from "@/server/network/server-information";
import { PageHeader } from "@/components/ui/page-header";

export const dynamic = "force-dynamic";

export default async function InformationPage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  if (!["super-admin", "manager"].includes(session.user.panelRole ?? ""))
    notFound();
  // Hardware and OS facts are read locally and render at once; the software
  // and maintenance inventory runs many host tools through the bridge, so it
  // streams in when ready.
  const info = completeServerInformation({
    ...(await localServerFacts()),
    software: [],
  });

  return (
    <div className="w-full space-y-5">
      <PageHeader
        title="Server information"
        description="Network, hardware, operating system, maintenance, and installed software on this server."
      />
      <ServerDetails info={info} />
      <Suspense fallback={<ServerInventoryLoading />}>
        <ServerInventory cloudPanel={session.record.cloudPanel} />
      </Suspense>
    </div>
  );
}

async function ServerInventory({
  cloudPanel,
}: {
  cloudPanel: CloudPanelSession;
}) {
  try {
    const inventory = await getCloudPanelClient().getServerInfo(cloudPanel);
    return (
      <>
        <ServerMaintenance maintenance={inventory.maintenance} />
        <InstalledSoftware software={inventory.software} />
      </>
    );
  } catch {
    return (
      <section
        role="alert"
        className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900"
      >
        Installed software and maintenance status could not be loaded. Refresh
        the page to try again.
      </section>
    );
  }
}
