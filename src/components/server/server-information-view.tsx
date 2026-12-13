import React from "react";
import { formatBytes, formatUptime } from "@/lib/format";
import {
  Cpu,
  Globe2,
  HardDrive,
  Link2,
  MemoryStick,
  MonitorCog,
  Network,
  Server,
  ShieldCheck,
  Timer,
  TriangleAlert,
} from "lucide-react";
import { CopyValue } from "@/components/ui/copy-value";
import type { ServerInformation } from "@/types/cloudpanel";

export function ServerInformationView({ info }: { info: ServerInformation }) {
  return (
    <div className="space-y-5">
      <ServerDetails info={info} />
      <ServerMaintenance maintenance={info.maintenance} />
      <InstalledSoftware software={info.software} />
    </div>
  );
}

/** Hostname, addresses, hardware and uptime. */
export function ServerDetails({
  info,
}: {
  info: Omit<ServerInformation, "software" | "maintenance">;
}) {
  // Older connected panels can briefly return the pre-v0.1.129 shape during a
  // rolling update. Preserve a useful page until that peer is upgraded.
  const ipv4Addresses = info.ipv4Addresses ?? (info.ip ? [info.ip] : []);
  const ipv6Addresses = info.ipv6Addresses ?? [];
  const facts = [
    { icon: Server, label: "Hostname", value: info.hostname },
    {
      icon: Link2,
      label: "Panel address",
      value: info.panelAddress || "Not configured",
    },
    {
      icon: Globe2,
      label: "IPv4 address",
      value: ipv4Addresses.join(", ") || "Not available",
    },
    {
      icon: Network,
      label: "IPv6 address",
      value: ipv6Addresses.join(", ") || "Not available",
    },
    { icon: MonitorCog, label: "Operating system", value: info.os },
    { icon: MonitorCog, label: "Kernel", value: info.kernel },
    { icon: Cpu, label: "Architecture", value: info.arch },
    {
      icon: Cpu,
      label: "Processor",
      value: `${info.cpuModel} · ${info.cpuCores} cores`,
    },
    {
      icon: MemoryStick,
      label: "Memory",
      value: formatBytes(info.memoryTotalBytes),
    },
    {
      icon: HardDrive,
      label: "Disk capacity",
      value: formatBytes(info.diskTotalBytes),
    },
    { icon: Timer, label: "Uptime", value: formatUptime(info.uptimeSeconds) },
  ];

  return (
    <section className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md sm:p-6">
      <div>
        <h3 className="font-bold">Server details</h3>
        <p className="mt-0.5 text-sm text-slate-500">
          Select any value to copy it.
        </p>
      </div>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {facts.map(({ icon: Icon, label, value }) => (
          <div
            key={label}
            className="flex min-w-0 items-start gap-3 rounded-xl border border-slate-200/60 bg-white/60 p-4"
          >
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-panel-50 text-panel-600">
              <Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                {label}
              </dt>
              <dd className="mt-0.5 text-sm font-semibold text-ink">
                <CopyValue value={value} className="break-all px-1 py-0.5">
                  {value}
                </CopyValue>
              </dd>
            </div>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function ServerMaintenance({
  maintenance,
}: {
  maintenance: ServerInformation["maintenance"];
}) {
  return (
    <>
      {maintenance ? (
        <section className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md sm:p-6">
          <div className="flex items-start gap-3">
            <span
              className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${
                maintenance.status === "current"
                  ? "bg-emerald-50 text-emerald-600"
                  : "bg-amber-50 text-amber-600"
              }`}
            >
              {maintenance.status === "current" ? (
                <ShieldCheck className="h-5 w-5" />
              ) : (
                <TriangleAlert className="h-5 w-5" />
              )}
            </span>
            <div>
              <h3 className="font-bold">Operating-system maintenance</h3>
              <p className="mt-1 text-sm text-slate-600">
                {maintenance.rebootRequired
                  ? "A reboot is required to finish installed updates."
                  : maintenance.securityUpdates > 0
                    ? `${maintenance.securityUpdates} security update${maintenance.securityUpdates === 1 ? " is" : "s are"} waiting to install.`
                    : "No security updates are waiting to install."}
              </p>
              <p className="mt-2 text-xs text-slate-500">
                {maintenance.availableUpdates} total package update
                {maintenance.availableUpdates === 1 ? "" : "s"} · Automatic
                security updates {maintenance.unattendedUpgrades ? "on" : "off"}
                {maintenance.lastPackageIndexAt
                  ? ` · Package list checked ${new Date(maintenance.lastPackageIndexAt).toLocaleString()}`
                  : ""}
              </p>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}

export function InstalledSoftware({
  software,
}: {
  software: ServerInformation["software"] | undefined;
}) {
  return (
    <section className="overflow-hidden rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
      <div className="border-b border-slate-200/70 px-5 py-4 sm:px-6">
        <h3 className="font-bold">Installed software</h3>
        <p className="mt-0.5 text-sm text-slate-500">
          Select a version to copy it.
        </p>
      </div>
      <div className="grid gap-px bg-slate-100 sm:grid-cols-2 lg:grid-cols-3">
        {(software ?? []).map((item) => (
          <div
            key={item.name}
            className="flex items-center justify-between gap-3 bg-white px-5 py-4"
          >
            <span className="text-sm font-semibold text-slate-700">
              {item.name}
            </span>
            <CopyValue value={item.version}>
              <code className="rounded-md bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-600">
                {item.version}
              </code>
            </CopyValue>
          </div>
        ))}
        {!software?.length && (
          <p className="bg-white px-5 py-8 text-sm text-slate-400 sm:col-span-2 lg:col-span-3">
            No software versions could be detected.
          </p>
        )}
      </div>
    </section>
  );
}

/** Placeholder while the software and maintenance inventory loads. */
export function ServerInventoryLoading() {
  return (
    <section
      role="status"
      className="animate-pulse rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md sm:p-6"
    >
      <h3 className="font-bold">Installed software and maintenance</h3>
      <p className="mt-0.5 text-sm text-slate-500">
        Checking installed versions and pending updates…
      </p>
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="h-12 rounded-xl bg-slate-100" />
        ))}
      </div>
    </section>
  );
}
