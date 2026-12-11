"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { LoaderCircle, Save, Trash2, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import type {
  CloudPanelSite,
  CloudPanelUser,
  SiteCreationOptions,
} from "@/types/cloudpanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { formatDate } from "@/lib/utils";
import { UptimeSettings } from "@/components/sites/uptime-settings";
import type { UptimeConfig, UptimeState } from "@/server/monitoring/store";

export function SiteSettings({
  initialSite,
  user,
  uptime,
}: {
  initialSite: CloudPanelSite;
  user: CloudPanelUser;
  uptime: { config: UptimeConfig; state: UptimeState };
}) {
  const router = useRouter();
  const [site, setSite] = useState(initialSite);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [dirty, setDirty] = useState(false);
  const [pendingHref, setPendingHref] = useState<string>();
  const allowLeave = useRef(false);
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    message: string;
    confirmationPhrase?: string;
    confirmText?: string;
    onConfirm: () => void;
  } | null>(null);

  const [options, setOptions] = useState<SiteCreationOptions | null>(null);

  const hasRuntime = ["php", "nodejs", "python"].includes(site.type ?? "");
  // The stored value can be verbose ("Node.js 22"); the dropdown works with
  // the bare version CloudPanel expects.
  const currentRuntime = (site.runtimeVersion ?? "").replace(/^[^\d]*/, "");
  const runtimeVersions =
    site.type === "php"
      ? options?.phpVersions
      : site.type === "nodejs"
        ? options?.nodeVersions
        : site.type === "python"
          ? options?.pythonVersions
          : undefined;
  const runtimeChoices = runtimeVersions
    ? runtimeVersions.includes(currentRuntime) || !currentRuntime
      ? runtimeVersions
      : [currentRuntime, ...runtimeVersions]
    : null;
  const assignedPort =
    typeof site.meta?.id === "number" &&
    Number.isInteger(site.meta.id) &&
    site.meta.id >= 1024 &&
    site.meta.id <= 65535
      ? site.meta.id
      : null;
  const hasAssignedUpstream =
    assignedPort !== null &&
    !site.meta?.parent &&
    ["nodejs", "python", "docker", "reverse-proxy"].includes(site.type ?? "");
  const assignedUpstream =
    assignedPort === null ? "" : `http://127.0.0.1:${assignedPort}`;
  const currentUpstream = ["nodejs", "python"].includes(site.type ?? "")
    ? typeof site.appPort === "number"
      ? `http://127.0.0.1:${site.appPort}`
      : "Not available"
    : site.reverseProxyUrl || "Not available";
  const usesAssignedUpstream = currentUpstream === assignedUpstream;

  useEffect(() => {
    if (!hasRuntime || !user.canCreateSites) return;
    fetch("/api/sites/options", { cache: "no-store" })
      .then((response) => response.json())
      .then((result) => {
        if (result.success)
          setOptions(result.data.options as SiteCreationOptions);
      })
      .catch(() => undefined);
  }, [hasRuntime, user.canCreateSites]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        formRef.current?.requestSubmit();
      }
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    function warnBeforeLeaving(event: BeforeUnloadEvent) {
      if (allowLeave.current) return;
      event.preventDefault();
      event.returnValue = "";
    }
    function warnBeforeFollowingLink(event: MouseEvent) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target = event.target;
      const link =
        target instanceof Element
          ? target.closest<HTMLAnchorElement>("a[href]")
          : null;
      if (!link || link.target === "_blank" || link.hasAttribute("download"))
        return;
      event.preventDefault();
      event.stopPropagation();
      setPendingHref(link.href);
    }
    window.addEventListener("beforeunload", warnBeforeLeaving);
    document.addEventListener("click", warnBeforeFollowingLink, true);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeLeaving);
      document.removeEventListener("click", warnBeforeFollowingLink, true);
    };
  }, [dirty]);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || confirmAction) return;
    setError("");
    setSaved(false);
    const data = new FormData(event.currentTarget);
    const body: Record<string, string | number> = {};
    for (const [field, current] of [
      ["label", site.label ?? ""],
      [
        "applicationRootDirectory",
        site.applicationRootDirectory ?? site.rootDirectory,
      ],
      ["servingDirectory", site.rootDirectory],
    ] as const) {
      const next = String(data.get(field) ?? "").trim();
      if (next !== (current ?? "")) body[field] = next;
    }
    if (["php", "nodejs", "python"].includes(site.type ?? ""))
      if (String(data.get("runtimeVersion") ?? "") !== currentRuntime)
        body.runtimeVersion = String(data.get("runtimeVersion") ?? "");
    if (["nodejs", "python"].includes(site.type ?? ""))
      if (Number(data.get("appPort")) !== site.appPort)
        body.appPort = Number(data.get("appPort"));
    if (
      (site.type === "reverse-proxy" || site.type === "docker") &&
      !site.meta?.parent
    )
      if (
        String(data.get("reverseProxyUrl") ?? "").trim() !==
        (site.reverseProxyUrl ?? "")
      )
        body.reverseProxyUrl = String(data.get("reverseProxyUrl") ?? "").trim();
    if (!Object.keys(body).length) {
      setSaved(true);
      setDirty(false);
      return;
    }
    if (body.appPort !== undefined || body.reverseProxyUrl !== undefined) {
      const previous =
        site.reverseProxyUrl ?? `http://127.0.0.1:${site.appPort}`;
      const next = body.reverseProxyUrl ?? `http://127.0.0.1:${body.appPort}`;
      setConfirmAction({
        title: "Change website routing",
        message: `Change the website upstream from ${previous} to ${next}? This updates where NGINX sends traffic immediately. Start and verify your application at the new address first. This does not change or restart the application.`,
        onConfirm: () => void submitSettings(body),
      });
      return;
    }
    await submitSettings(body);
  }

  async function submitSettings(body: Record<string, string | number>) {
    setBusy(true);
    try {
      const response = await fetch(
        `/api/sites/${encodeURIComponent(site.domain)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const result = await response.json();
      if (!result.success)
        throw new Error(result.error?.message || "Update failed.");
      setSite(result.data.site);
      setSaved(true);
      setDirty(false);
      toast.success("Website settings saved");
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Update failed.");
    } finally {
      setBusy(false);
      setConfirmAction(null);
    }
  }

  function remove() {
    setConfirmAction({
      title: "Delete website",
      message:
        site.type === "docker"
          ? `Permanently delete ${site.domain}, stop and remove every container in its dedicated rootless daemon, remove its images, volumes, migration state, and files, then disable the user service and lingering? This action cannot be undone.`
          : `Permanently delete ${site.domain}, its databases and its files? This action cannot be undone.`,
      confirmationPhrase: site.domain,
      confirmText: "Delete website",
      onConfirm: async () => {
        setConfirmAction(null);
        setBusy(true);
        setError("");
        try {
          const response = await fetch(
            `/api/sites/${encodeURIComponent(site.domain)}`,
            {
              method: "DELETE",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ confirmation: site.domain }),
            },
          );
          const result = await response.json();
          if (!result.success)
            throw new Error(result.error?.message || "Deletion failed.");
          router.replace("/sites");
          router.refresh();
        } catch (reason) {
          setError(
            reason instanceof Error ? reason.message : "Deletion failed.",
          );
          setBusy(false);
        }
      },
    });
  }

  return (
    <div className="w-full space-y-5">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-ink drop-shadow-sm">
          Settings
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          {site.application || site.type} · Site user:{" "}
          {site.siteUser || "not available"}
        </p>
      </div>

      <section className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-card sm:p-6">
        <h3 className="font-bold">Website details</h3>
        <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Runtime", site.runtimeVersion || "Not applicable"],
            ["Site user", site.siteUser || "Not available"],
            [
              "Status",
              site.status
                ? site.status[0].toUpperCase() + site.status.slice(1)
                : "Unknown",
            ],
            ["Created", formatDate(site.createdAt)],
          ].map(([term, value]) => (
            <div key={term} className="rounded-xl bg-slate-50 p-3">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                {term}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-slate-700">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {site.meta?.parent && (
        <div className="border-panel-200/60 rounded-xl border bg-panel-50/40 p-4 text-sm text-slate-600">
          This website is a project endpoint
          {site.meta.serviceName ? (
            <>
              {" "}
              (<span className="font-semibold">{site.meta.serviceName}</span>)
            </>
          ) : null}{" "}
          of{" "}
          <Link
            href={`/sites/${encodeURIComponent(site.meta.parent)}/settings`}
            className="font-semibold text-panel-700 hover:underline"
          >
            {site.meta.parent}
          </Link>
          . It proxies one port of that website&apos;s stack — files, databases,
          and operations are managed on the parent.
        </div>
      )}

      {error && (
        <div className="animate-zoom-in rounded-xl border border-red-200/60 bg-red-50/40 p-4 text-sm text-red-600">
          <div className="flex items-center gap-2 font-bold">
            <AlertTriangle className="h-4 w-4" /> Error
          </div>
          <div className="mt-1">{error}</div>
        </div>
      )}

      <form
        ref={formRef}
        onSubmit={save}
        onChange={() => {
          setDirty(true);
          setSaved(false);
        }}
        className="animate-fade-in overflow-hidden rounded-2xl border border-white/40 bg-white/60 shadow-card backdrop-blur-md transition-all hover:shadow-card-hover"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200/50 bg-slate-50/40 px-5 py-4 sm:px-6">
          <div>
            <h3 className="font-bold">Website configuration</h3>
            <p className="mt-1 text-sm text-slate-500">
              Save only the settings you change. Traffic changes reload NGINX.
            </p>
          </div>
          {user.canCreateSites && (
            <kbd className="flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-500 shadow-sm">
              <span className="opacity-70">Ctrl/⌘</span> <span>S</span>
            </kbd>
          )}
        </div>
        <div className="grid gap-5 p-5 sm:grid-cols-2 sm:p-6">
          <div className="sm:col-span-2">
            <Label htmlFor="label" className="font-medium text-slate-700">
              Label
            </Label>
            <Input
              id="label"
              name="label"
              defaultValue={site.label}
              maxLength={80}
              disabled={!user.canCreateSites}
              placeholder="For example, Customer portal"
              className="mt-1.5 bg-white/70"
            />
            <p className="mt-1.5 text-xs text-slate-400">
              Optional private identification shown in the website list.
            </p>
          </div>
          <div>
            <Label
              htmlFor="applicationRootDirectory"
              className="font-medium text-slate-700"
            >
              Project folder
            </Label>
            <Input
              id="applicationRootDirectory"
              name="applicationRootDirectory"
              defaultValue={site.applicationRootDirectory ?? site.rootDirectory}
              disabled={!user.canCreateSites}
              className="mt-1.5 bg-white/70 transition-all focus:ring-2 focus:ring-panel-500/50"
            />
            <p className="mt-1.5 text-xs text-slate-400">
              Project workspace used by Git, File Manager, Terminal, Operations,
              Environment, and backups.
            </p>
          </div>
          {hasAssignedUpstream && (
            <div
              className="border-panel-200 rounded-xl border bg-panel-50/50 p-4 sm:col-span-2"
              aria-label="Assigned website port"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold text-slate-800">
                  Assigned website port
                </h4>
                <code className="rounded bg-white px-2 py-1 text-sm font-semibold text-panel-700">
                  {assignedPort}
                </code>
              </div>
              <p className="mt-2 text-sm text-slate-600">
                This port matches site id {assignedPort}. Configure the
                application to listen on <b>127.0.0.1:{assignedPort}</b> so the
                website id, user, and traffic target stay aligned.
              </p>
              {!usesAssignedUpstream && (
                <p className="mt-2 text-xs text-amber-700">
                  Existing custom upstream: <b>{currentUpstream}</b>. It stays
                  active unless you deliberately change it in Advanced settings.
                </p>
              )}
            </div>
          )}
          <details className="rounded-lg border p-4 sm:col-span-2">
            <summary className="cursor-pointer font-medium">
              Advanced: public folder and website routing
            </summary>
            <p className="mt-2 text-sm text-slate-500">
              Keep these defaults unless your deployment needs a different
              public folder or upstream. For PHP and static sites, the public
              folder is often the project&apos;s public subfolder.
            </p>
            <div className="mt-4 grid gap-5 sm:grid-cols-2">
              <div>
                <Label
                  htmlFor="servingDirectory"
                  className="font-medium text-slate-700"
                >
                  Public web folder
                </Label>
                <Input
                  id="servingDirectory"
                  name="servingDirectory"
                  defaultValue={site.rootDirectory}
                  disabled={!user.canCreateSites}
                  className="mt-1.5 bg-white/70 transition-all focus:ring-2 focus:ring-panel-500/50"
                />
                <p className="mt-1.5 text-xs text-slate-400">
                  Document root served by NGINX, commonly the project&apos;s
                  public folder for PHP or static websites.
                </p>
              </div>
              {hasRuntime && (
                <div>
                  <Label
                    htmlFor="runtimeVersion"
                    className="font-medium text-slate-700"
                  >
                    Runtime version
                  </Label>
                  {runtimeChoices ? (
                    <Select
                      id="runtimeVersion"
                      name="runtimeVersion"
                      defaultValue={currentRuntime || runtimeChoices[0]}
                      disabled={!user.canCreateSites}
                      className="mt-1.5 bg-white/70"
                    >
                      {runtimeChoices.map((version) => (
                        <option key={version} value={version}>
                          {site.type === "php"
                            ? "PHP"
                            : site.type === "nodejs"
                              ? "Node.js"
                              : "Python"}{" "}
                          {version}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input
                      id="runtimeVersion"
                      name="runtimeVersion"
                      defaultValue={currentRuntime || site.runtimeVersion}
                      disabled={!user.canCreateSites}
                      className="mt-1.5 bg-white/70 transition-all focus:ring-2 focus:ring-panel-500/50"
                    />
                  )}
                </div>
              )}
              {["nodejs", "python"].includes(site.type ?? "") && (
                <div>
                  <Label
                    htmlFor="appPort"
                    className="font-medium text-slate-700"
                  >
                    Custom website port
                  </Label>
                  <Input
                    id="appPort"
                    name="appPort"
                    type="number"
                    min={1024}
                    max={65535}
                    defaultValue={site.appPort}
                    disabled={!user.canCreateSites}
                    className="mt-1.5 bg-white/70 transition-all focus:ring-2 focus:ring-panel-500/50"
                  />
                  <p className="mt-1.5 text-xs text-slate-400">
                    Keep the assigned site-id port unless the application cannot
                    use it. Before changing this fallback, start and verify the
                    application on the new loopback port. Operations supplies
                    PORT when it starts the application.
                  </p>
                </div>
              )}
              {(site.type === "reverse-proxy" || site.type === "docker") &&
                !site.meta?.parent && (
                  <div>
                    <Label
                      htmlFor="reverseProxyUrl"
                      className="font-medium text-slate-700"
                    >
                      Custom website upstream
                    </Label>
                    <Input
                      id="reverseProxyUrl"
                      name="reverseProxyUrl"
                      defaultValue={site.reverseProxyUrl}
                      disabled={!user.canCreateSites}
                      className="mt-1.5 bg-white/70 transition-all focus:ring-2 focus:ring-panel-500/50"
                    />
                    {site.type === "docker" && (
                      <p className="mt-1.5 text-xs text-slate-400">
                        Prefer the assigned site-id port. Use the
                        container&apos;s published host port on 127.0.0.1, not
                        its internal port. For example, a 127.0.0.1:
                        {assignedPort ?? "<site id>"}:80 mapping uses{" "}
                        {assignedUpstream || "http://127.0.0.1:<site id>"} here.
                      </p>
                    )}
                    {site.type === "reverse-proxy" && (
                      <p className="mt-1.5 text-xs text-slate-400">
                        Prefer {assignedUpstream || "the assigned site-id port"}
                        . Use a different target only when the application
                        cannot use that port or the upstream lives elsewhere.
                      </p>
                    )}
                  </div>
                )}
            </div>
          </details>
          {saved && (
            <p
              role="status"
              className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700 sm:col-span-2"
            >
              Website settings saved.
            </p>
          )}
        </div>
        {user.canCreateSites && (
          <div className="flex justify-end border-t border-slate-200/50 bg-slate-50/40 px-5 py-4 sm:px-6">
            <Button
              type="submit"
              disabled={busy}
              className="shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow"
            >
              {busy ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}{" "}
              Save changes
            </Button>
          </div>
        )}
      </form>
      <UptimeSettings
        domain={site.domain}
        initial={uptime}
        canWrite={user.canCreateSites}
      />
      {user.canCreateSites && (
        <section className="flex flex-col gap-4 rounded-2xl border border-red-200/60 bg-gradient-to-br from-red-50/50 to-white/50 p-5 shadow-sm backdrop-blur-sm sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div>
            <h3 className="font-bold text-red-700">
              {site.meta?.parent ? "Delete project endpoint" : "Delete website"}
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              {site.meta?.parent
                ? "Removes this service's domain and proxy configuration. The parent website is not affected."
                : "Permanently removes its configuration, databases, and files."}
            </p>
          </div>
          <Button
            type="button"
            variant="danger"
            className="shrink-0"
            onClick={remove}
            disabled={busy}
          >
            <Trash2 className="h-4 w-4" /> Delete website
          </Button>
        </section>
      )}

      {confirmAction && (
        <ConfirmDialog
          title={confirmAction.title}
          message={confirmAction.message}
          confirmationPhrase={confirmAction.confirmationPhrase}
          confirmText={confirmAction.confirmText}
          onConfirm={confirmAction.onConfirm}
          onCancel={() => setConfirmAction(null)}
          busy={busy}
        />
      )}
      {pendingHref && (
        <ConfirmDialog
          title="Discard unsaved website settings?"
          message="Leaving this page will discard your unsaved website settings."
          confirmText="Discard and leave"
          variant="default"
          onCancel={() => setPendingHref(undefined)}
          onConfirm={() => {
            allowLeave.current = true;
            window.location.assign(pendingHref);
          }}
        />
      )}
    </div>
  );
}
