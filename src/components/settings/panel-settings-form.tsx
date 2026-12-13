import Link from "next/link";
import {
  BellRing,
  CheckCircle2,
  Globe2,
  Hash,
  Pencil,
  SlidersHorizontal,
  TriangleAlert,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  CardBody,
  CardSection,
  CollapsibleCard,
} from "@/components/ui/card";
import { UpdateManager } from "@/components/settings/update-manager";
import type { UpdateState } from "@/server/updates/panel-updater";
import type { NotificationDelivery } from "@/server/notifications/history";
import {
  NotificationManager,
  type PublicNotificationSettings,
} from "@/components/settings/notification-manager";
import { MonitoringManager } from "@/components/settings/monitoring-manager";
import type { MonitoringSettings } from "@/server/monitoring/store";
import { SecurityPolicyManager } from "@/components/settings/security-policy-manager";
import type { SecuritySettings, ServerProfile } from "@/server/settings/store";
import { ServerIdentityManager } from "@/components/settings/server-identity-manager";
import { PanelAddress } from "@/components/settings/panel-address";
import { PanelStateBackup } from "@/components/settings/panel-state-backup";
import { SchedulerHealth } from "@/components/settings/scheduler-health";
import { InstallationRegistration } from "@/components/settings/installation-registration";
import type { PublicRegistrationState } from "@/server/registration/store";
import { settingsSections } from "@/components/settings/sections";
import { PageHeader } from "@/components/ui/page-header";

type Category = { id: string; label: string; start: number; end: number };

export function PanelSettingsForm({
  baseDomain,
  addressMode,
  serverIp,
  wildcardDomain,
  pointed,
  categories,
  update,
  notifications,
  notificationDeliveries,
  monitoring,
  security,
  registration,
  accountConnectUrl,
  serverProfile,
  panelDomain,
}: {
  baseDomain: string;
  addressMode: "sslip" | "custom";
  serverIp: string;
  wildcardDomain: string;
  pointed: boolean;
  categories: Category[];
  update: UpdateState;
  notifications: PublicNotificationSettings;
  notificationDeliveries: NotificationDelivery[];
  monitoring: MonitoringSettings;
  security: SecuritySettings;
  registration: PublicRegistrationState;
  accountConnectUrl: string;
  serverProfile: ServerProfile;
  panelDomain: string;
}) {
  const panelAddress = `panel.${serverIp}.${baseDomain}`;

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5">
      <PageHeader
        title="Panel settings"
        description="Updates, security and recovery for this panel. Advanced settings stay available below."
      />

      <UpdateManager initialState={update} />
      <CollapsibleCard
        id="server-identity"
        defaultOpen={!serverProfile.nickname}
        {...settingsSections.server}
      >
        <ServerIdentityManager
          initialProfile={serverProfile}
          serverIp={serverIp}
          address={panelDomain}
        />
      </CollapsibleCard>
      <CollapsibleCard
        id="panelavo-cloud-registration"
        {...settingsSections.cloud}
      >
        <InstallationRegistration
          initialState={registration}
          accountConnectUrl={accountConnectUrl}
        />
      </CollapsibleCard>
      <CollapsibleCard id="security" {...settingsSections.security}>
        <SecurityPolicyManager initialSettings={security} />
      </CollapsibleCard>
      <CollapsibleCard id="recovery" {...settingsSections.recovery}>
        <PanelStateBackup />
      </CollapsibleCard>
      <CollapsibleCard
        id="notifications"
        icon={BellRing}
        title="Notifications and monitoring"
        description="Alert delivery, resource thresholds and background service health."
      >
        <CardSection {...settingsSections.notifications}>
          <NotificationManager
            initialSettings={notifications}
            initialDeliveries={notificationDeliveries}
          />
        </CardSection>
        <CardSection {...settingsSections.monitoring}>
          <MonitoringManager initialSettings={monitoring} />
        </CardSection>
        <CardSection id="background-services" {...settingsSections.services}>
          <SchedulerHealth />
        </CardSection>
      </CollapsibleCard>
      <CollapsibleCard
        id="panel-addresses"
        icon={SlidersHorizontal}
        title="Advanced panel settings"
        description="Panel address, base domain and site id ranges."
      >
        <CardSection {...settingsSections.address}>
          <PanelAddress />
        </CardSection>
        <CardSection
          icon={Globe2}
          title="Base domain"
          actions={
            <Button asChild size="sm" variant="outline">
              <Link href="/setup?reconfigure=1">
                <Pencil className="h-4 w-4" /> Change
              </Link>
            </Button>
          }
        >
          <CardBody className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-xl font-semibold text-ink">
                {baseDomain}
              </span>
              <Badge tone={addressMode === "sslip" ? "brand" : "neutral"}>
                {addressMode === "sslip" ? "sslip.io — recommended" : "Custom DNS"}
              </Badge>
            </div>

            {pointed ? (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700">
                <CheckCircle2 className="h-4 w-4" /> Configured — address
                resolves to this server
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-700">
                <TriangleAlert className="h-4 w-4" />{" "}
                {addressMode === "sslip"
                  ? "sslip.io hostname"
                  : `Wildcard ${wildcardDomain}`}{" "}
                is not resolving here
              </span>
            )}

            <dl className="grid gap-3 rounded-xl bg-slate-50 px-4 py-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-slate-500">Default panel address</dt>
                <dd className="mt-0.5 break-all font-mono text-slate-700">
                  {panelAddress}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">
                  {addressMode === "sslip" ? "Address mode" : "Wildcard DNS"}
                </dt>
                <dd className="mt-0.5 break-all font-mono text-slate-700">
                  {addressMode === "sslip" ? "sslip.io" : wildcardDomain}
                </dd>
              </div>
            </dl>
          </CardBody>
        </CardSection>
        <CardSection
          icon={Hash}
          title="Site id ranges"
          description="Each website reserves one identity from its category and uses the site user name site-<id>. New port-based applications use that same id as their collision-checked private port."
        >
          <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100 text-sm">
            {categories.map((category) => (
              <div
                key={category.id}
                className="flex items-center justify-between px-5 py-3 sm:px-6"
              >
                <span className="font-medium text-slate-700">
                  {category.label}
                </span>
                <span className="font-mono text-slate-500">
                  {category.start}–{category.end}
                </span>
              </div>
            ))}
          </div>
        </CardSection>
      </CollapsibleCard>
    </div>
  );
}
