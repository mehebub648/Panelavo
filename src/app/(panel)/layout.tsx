import { redirect } from "next/navigation";
import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { getSystemStatus } from "@/server/network/system-status";
import { UpdateMaintenanceGuard } from "@/components/settings/update-maintenance-guard";
import { isPanelUpdateRunning } from "@/server/updates/panel-updater";
import { getServerProfile } from "@/server/settings/store";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

export const dynamic = "force-dynamic";

export default async function PanelLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  const [updateRunning, status, profile] = await Promise.all([
    isPanelUpdateRunning(),
    getSystemStatus(),
    getServerProfile(),
  ]);
  if (!status.baseDomain) redirect("/setup");
  const server = {
    nickname: profile.nickname,
    ip: status.serverIp,
    address: getPanelPublicDomain() ?? "",
  };
  return (
    <>
      <UpdateMaintenanceGuard initialRunning={updateRunning} />
      <AppShell user={session.user} server={server}>
        {!status.ready && (
          <div
            role="status"
            className="mb-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
          >
            <p className="font-semibold">
              Generated website addresses need attention
            </p>
            <p className="mt-1">
              {status.reason} Existing website management remains available. New
              website creation is paused until DNS is ready.
            </p>
            <Link
              href="/setup?reconfigure=1"
              className="mt-2 inline-block font-semibold underline"
            >
              Check address setup
            </Link>
          </div>
        )}
        {children}
      </AppShell>
    </>
  );
}
