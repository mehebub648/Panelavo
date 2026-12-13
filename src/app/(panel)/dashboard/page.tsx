import type { Metadata } from "next";
import { DashboardView } from "@/components/dashboard/dashboard-view";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { getHealthSummary } from "@/server/health/site-health";
import { getMonitoringSettings } from "@/server/monitoring/store";
import { getResourceHistory } from "@/server/system/resource-history";
import { getServerProfile } from "@/server/settings/store";

export const metadata: Metadata = { title: "Dashboard" };
export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  const elevated =
    session.user.panelRole === "super-admin" ||
    session.user.panelRole === "manager";
  const now = Date.now();
  const [summary, history, settings, profile] = await Promise.all([
    getHealthSummary(panelActorFromSession(session), now).catch((error) => {
      console.error("Could not load website health:", error);
      return null;
    }),
    elevated ? getResourceHistory() : Promise.resolve([]),
    getMonitoringSettings(),
    getServerProfile(),
  ]);
  return (
    <DashboardView
      summary={summary}
      server={
        elevated
          ? {
              point: history.at(-1),
              limits: settings.resources,
              expiresOn: profile.expiresOn,
              canEditExpiry: session.user.panelRole === "super-admin",
            }
          : undefined
      }
      canCreateSites={session.user.canCreateSites}
      now={now}
    />
  );
}
