import type { Metadata } from "next";
import { SiteOverview } from "@/components/sites/site-overview";
import {
  canWriteSites,
  panelActorFromSession,
  requireAccessibleSiteOrRedirect,
} from "@/server/auth/site-access";
import { getSiteOverview } from "@/server/health/site-health";
import { getSiteRootOverride } from "@/server/sites/site-root-overlay";

export const metadata: Metadata = { title: "Overview" };
export const dynamic = "force-dynamic";

export default async function SiteOverviewPage({
  params,
}: {
  params: Promise<{ domain: string }>;
}) {
  const domain = decodeURIComponent((await params).domain);
  const { session, site } = await requireAccessibleSiteOrRedirect(domain, {
    allowDuringUpdate: true,
  });
  const now = Date.now();
  const [overview, applicationRoot] = await Promise.all([
    getSiteOverview(panelActorFromSession(session), domain, now),
    getSiteRootOverride(domain),
  ]);
  return (
    <SiteOverview
      overview={overview}
      applicationRoot={applicationRoot ?? site.rootDirectory}
      canWrite={canWriteSites(session.user)}
      now={now}
    />
  );
}
