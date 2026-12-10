import Link from "next/link";
import { CheckCircle2, Globe2, Pencil, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { UpdateManager } from "@/components/settings/update-manager";
import type { UpdateState } from "@/server/updates/panel-updater";
import {
  NotificationManager,
  type PublicNotificationSettings,
} from "@/components/settings/notification-manager";
import { MonitoringManager } from "@/components/settings/monitoring-manager";
import type { MonitoringSettings } from "@/server/monitoring/store";
import { SecurityPolicyManager } from "@/components/settings/security-policy-manager";
import type { SecuritySettings } from "@/server/settings/store";
import { ConnectedServers } from "@/components/settings/connected-servers";
import { PanelAddress } from "@/components/settings/panel-address";
import { PanelStateBackup } from "@/components/settings/panel-state-backup";
import { SchedulerHealth } from "@/components/settings/scheduler-health";
import { InstallationRegistration } from "@/components/settings/installation-registration";
import type { PublicRegistrationState } from "@/server/registration/store";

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
  monitoring,
  security,
  registration,
  accountConnectUrl,
}: {
  baseDomain: string;
  addressMode: "sslip" | "custom";
  serverIp: string;
  wildcardDomain: string;
  pointed: boolean;
  categories: Category[];
  update: UpdateState;
  notifications: PublicNotificationSettings;
  monitoring: MonitoringSettings;
  security: SecuritySettings;
  registration: PublicRegistrationState;
  accountConnectUrl: string;
}) {
  const panelAddress = `panel.${serverIp}.${baseDomain}`;

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-ink">
          Panel settings
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          Updates, security and recovery for this panel. Advanced settings stay
          available below.
        </p>
      </div>

      <UpdateManager initialState={update} />
      <details className="rounded-2xl border bg-white p-5" id="panelavo-cloud-registration">
        <summary className="cursor-pointer font-bold">
          Panelavo Cloud account
        </summary>
        <div className="mt-4">
          <InstallationRegistration
            initialState={registration}
            accountConnectUrl={accountConnectUrl}
          />
        </div>
      </details>
      <details className="rounded-2xl border bg-white p-5" id="security">
        <summary className="cursor-pointer font-bold">Security</summary>
        <div className="mt-4">
          <SecurityPolicyManager initialSettings={security} />
        </div>
      </details>
      <details className="rounded-2xl border bg-white p-5" id="recovery">
        <summary className="cursor-pointer font-bold">Panel recovery</summary>
        <div className="mt-4">
          <PanelStateBackup />
        </div>
      </details>
      <details className="rounded-2xl border bg-white p-5">
        <summary className="cursor-pointer font-bold">Connections</summary>
        <div className="mt-4">
          <ConnectedServers />
        </div>
      </details>
      <details className="rounded-2xl border bg-white p-5" id="notifications">
        <summary className="cursor-pointer font-bold">
          Notifications and monitoring
        </summary>
        <div className="mt-4 space-y-5">
          <NotificationManager initialSettings={notifications} />
          <MonitoringManager initialSettings={monitoring} />
          <SchedulerHealth />
        </div>
      </details>
      <details className="rounded-2xl border bg-white p-5" id="panel-addresses">
        <summary className="cursor-pointer font-bold">
          Advanced panel settings
        </summary>
        <div className="mt-4 space-y-5">
          <PanelAddress />
          <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card">
            <div className="flex items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6">
              <div className="flex items-center gap-3">
                <span className="grid h-10 w-10 place-items-center rounded-xl bg-panel-50 text-panel-600">
                  <Globe2 className="h-5 w-5" />
                </span>
                <h3 className="font-bold">Base domain</h3>
              </div>
              <Button asChild size="sm" variant="outline">
                <Link href="/setup?reconfigure=1">
                  <Pencil className="h-4 w-4" /> Change
                </Link>
              </Button>
            </div>

            <div className="space-y-4 p-5 sm:p-6">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xl font-semibold text-ink">
                  {baseDomain}
                </span>
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    addressMode === "sslip"
                      ? "bg-panel-50 text-panel-700"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  {addressMode === "sslip"
                    ? "sslip.io — recommended"
                    : "Custom DNS"}
                </span>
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
            </div>
          </section>

          <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card">
            <div className="border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6">
              <h3 className="font-bold">Site id ranges</h3>
              <p className="text-sm text-slate-500">
                Each website reserves one identity from its category and uses
                the site user name site-&lt;id&gt;. New port-based applications
                use that same id as their collision-checked private port.
              </p>
            </div>
            <div className="divide-y divide-slate-100 text-sm">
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
          </section>
        </div>
      </details>
    </div>
  );
}
