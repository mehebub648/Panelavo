import type { Metadata } from "next";
import { SiteList } from "@/components/sites/site-list";
import { requireUser, requireUserOrRedirect } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { listSitesWithHealth } from "@/server/health/site-health";

export const metadata: Metadata = { title: "Websites" };

/** The list as `GET /api/sites` returns it, or undefined to let the client load it. */
async function initialSites() {
  try {
    // Same gating as the API route, so an update in progress still shows the
    // client's usual message instead of a list read mid-update.
    return await listSitesWithHealth(
      panelActorFromSession(await requireUser()),
    );
  } catch {
    return undefined;
  }
}

export default async function SitesPage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  return <SiteList user={session.user} initialSites={await initialSites()} />;
}
