"use client";

import { Dialog } from "@/components/ui/dialog";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CheckCircle2,
  Ban,
  Bot,
  Cloud,
  Copy,
  Database,
  EyeOff,
  ExternalLink,
  KeyRound,
  LockKeyhole,
  LoaderCircle,
  Plus,
  Save,
  Shield,
  Trash2,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  FileManager,
  type FileManagerData,
} from "@/components/sites/file-manager";
import { CodeEditor, preloadCodeEditor } from "@/components/ui/code-editor";
import { certAlternativeNames } from "@/lib/domains";
import {
  DatabaseExposureControls,
  type DatabaseExposureItem,
  type DatabaseGatewaySummary,
} from "@/components/sites/database-exposure";
import { EmptyState } from "@/components/ui/empty-state";
import { CronManager, type CronData } from "@/components/sites/cron-manager";
import {
  DatabaseImportDialog,
  DatabasePasswordDialog,
} from "@/components/sites/database-tools";
import { formatBytes } from "@/lib/format";
import { LogsManager, type LogsData } from "@/components/sites/logs-manager";

type DatabaseItem = DatabaseExposureItem & { bytes?: number; tables?: number };
type CertificateItem = {
  id: string;
  type?: string;
  domains?: string[];
  expiresAt?: string;
  default?: boolean;
};
type FtpItem = { username: string; home?: string };
type Data = Record<string, unknown> & {
  content?: string;
  items?: unknown[];
  blockedIps?: string[];
  blockedBots?: string[];
  basicAuth?: { active?: boolean; username?: string };
  cloudflareOnly?: boolean;
  primary?: string;
  ssh?: string[];
  ftp?: FtpItem[];
  path?: string;
  sitePath?: string;
  keyPair?: {
    exists?: boolean;
    publicKey?: string;
    privateKeyMasked?: string;
    fingerprint?: string;
  };
  gateway?: DatabaseGatewaySummary;
};

export function SiteSectionManager({
  domain,
  section,
  initialData,
  databaseManagerUrl,
  allowLocalSecrets = true,
  displayOnly = false,
  canWrite = true,
}: {
  domain: string;
  section: string;
  initialData: Data;
  // Dedicated phpMyAdmin site (database.<ip>.<base>) with a trusted
  // certificate; replaces CloudPanel's self-signed, firewalled :8443/pma.
  databaseManagerUrl?: string | null;
  allowLocalSecrets?: boolean;
  displayOnly?: boolean;
  canWrite?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const data = initialData;
  const [openForm, setOpenForm] = useState<string | null>(null);
  const [importTarget, setImportTarget] = useState<string | null>(null);
  const [passwordTarget, setPasswordTarget] = useState<DatabaseItem | null>(
    null,
  );
  const [editorContent, setEditorContent] = useState(
    String(initialData.content ?? ""),
  );
  const [savedEditorContent, setSavedEditorContent] = useState(
    String(initialData.content ?? ""),
  );

  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    message: string;
    confirmationPhrase?: string;
    onConfirm: () => void;
  } | null>(null);

  async function act(input: Record<string, unknown>, skipConfirm = false) {
    if (busy) return false;
    if (String(input.action).includes("delete") && !skipConfirm) {
      const name = String(input.name ?? input.username ?? input.value ?? "").trim();
      const database = section === "databases";
      setConfirmAction({
        title: database ? "Delete database" : "Remove item",
        message: database
          ? `Permanently delete the database ${name} and all of its data? This action cannot be undone.`
          : `Remove ${name || "this item"}? This action cannot be undone.`,
        ...(database && name ? { confirmationPhrase: name } : {}),
        onConfirm: () => {
          setConfirmAction(null);
          void act(input, true);
        },
      });
      return false;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(
        `/api/sites/${encodeURIComponent(domain)}/sections/${section}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      const result = await response.json();
      if (!result.success)
        throw new Error(
          result.error?.message || "The server could not apply the change.",
        );
      toast.success("Changes applied");
      router.refresh();
      return true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Operation failed.";
      setError(message);
      // The inline error is shown only inside the create and certificate
      // forms; a failed delete or activation must still be visible.
      toast.error(message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  // Opens phpMyAdmin already signed in as the database's own user. The tab
  // must be opened synchronously inside the click (popup blockers), then
  // navigated once the server returns the one-time signon URL.
  async function openDatabase(name: string) {
    const tab = window.open("", "_blank");
    try {
      const response = await fetch(
        `/api/sites/${encodeURIComponent(domain)}/sections/${section}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "manage-login", name }),
        },
      );
      const result = await response.json();
      const url = result.success ? String(result.data?.url ?? "") : "";
      if (!url)
        throw new Error(
          result.error?.message ||
            "The phpMyAdmin sign-in could not be prepared.",
        );
      if (tab) tab.location.href = url;
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (reason) {
      tab?.close();
      toast.error(
        reason instanceof Error
          ? reason.message
          : "The phpMyAdmin sign-in failed.",
      );
    }
  }

  useEffect(() => {
    void preloadCodeEditor().catch(() => undefined);
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        const target = event.target as HTMLElement;
        const form = target.closest("form");
        if (form) {
          event.preventDefault();
          form.requestSubmit();
        }
      }
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  function submit(action: string, event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    return act({ action, ...values });
  }
  const card =
    "overflow-hidden rounded-2xl border border-white/40 bg-white/60 backdrop-blur-md shadow-card transition-all hover:shadow-card-hover animate-fade-in p-5 sm:p-6";
  const feedback = error ? (
    <p
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
    >
      {error}
    </p>
  ) : null;

  function renderContent() {
    if (section === "vhost")
      return (
        <div className={card}>
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              const saved = await act({
                action: "save",
                content: editorContent,
              });
              if (saved) setSavedEditorContent(editorContent);
            }}
            className="space-y-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-bold">NGINX configuration</h3>
                <p className="text-sm text-slate-500">
                  Invalid configurations are automatically rolled back.
                </p>
              </div>
              <kbd className="flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-500 shadow-sm">
                <span className="opacity-70">Ctrl/⌘</span> <span>Enter</span>
              </kbd>
            </div>
            <input type="hidden" name="content" value={editorContent} />
            <CodeEditor
              value={editorContent}
              onChange={setEditorContent}
              language="nginx"
              height="62vh"
              ariaLabel="NGINX configuration"
            />
            {feedback}
            <div className="flex items-center justify-between gap-3">
              <p
                className={`flex items-center gap-2 text-sm font-medium ${editorContent === savedEditorContent ? "text-emerald-600" : "text-amber-600"}`}
              >
                {busy ? (
                  <>
                    <LoaderCircle className="h-4 w-4 animate-spin" /> Saving…
                  </>
                ) : editorContent === savedEditorContent ? (
                  <>
                    <CheckCircle2 className="h-4 w-4" /> Saved
                  </>
                ) : (
                  <>
                    <span className="h-2 w-2 rounded-full bg-amber-500" />{" "}
                    Unsaved changes
                  </>
                )}
              </p>
              <Button disabled={busy || editorContent === savedEditorContent}>
                {busy ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}{" "}
                Save and reload NGINX
              </Button>
            </div>
          </form>
        </div>
      );

    if (section === "databases")
      return (
        <div className="grid gap-5">
          <section className={card}>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-bold">Databases</h2>
                <p className="mt-1 text-sm text-slate-500">
                  {allowLocalSecrets
                    ? "Manage databases and open them in phpMyAdmin — Manage signs you in as the database's own user automatically."
                    : "Manage databases. Public exposure and one-time phpMyAdmin access remain local to this Node."}
                </p>
              </div>
              <div className="flex gap-2">
                {allowLocalSecrets && databaseManagerUrl && (
                  <Button asChild variant="outline" size="sm">
                    <a
                      href={databaseManagerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <ExternalLink className="h-4 w-4" /> Open phpMyAdmin
                    </a>
                  </Button>
                )}
                <Button
                  size="sm"
                  onClick={() =>
                    setOpenForm(openForm === "database" ? null : "database")
                  }
                >
                  <Plus className="h-4 w-4" /> Add database
                </Button>
              </div>
            </div>
            <div className="space-y-3">
              {data.gateway && !data.gateway.ready ? (
                <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                  Secure database exposure is unavailable until a Super Admin
                  runs trusted setup. Existing endpoints remain fail-closed and
                  can still be revoked.
                </p>
              ) : null}
              {((data.items as DatabaseItem[]) ?? []).map((item) => (
                <div
                  key={item.id}
                  className="group flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200/60 bg-white/50 p-4 transition-all hover:bg-white hover:shadow-sm"
                >
                  <div className="flex gap-3">
                    <Database className="text-panel-600" />
                    <div>
                      <b>{item.name}</b>
                      <p className="text-xs text-slate-500">
                        {item.users?.join(", ") || "No users"}
                        {item.bytes !== undefined &&
                          ` · ${formatBytes(item.bytes, "Empty")} in ${item.tables ?? 0} table${item.tables === 1 ? "" : "s"}`}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {allowLocalSecrets && (
                      <DatabaseExposureControls
                        domain={domain}
                        item={item}
                        gateway={data.gateway ?? {}}
                      />
                    )}
                    {allowLocalSecrets && databaseManagerUrl && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void openDatabase(item.name)}
                      >
                        <ExternalLink className="h-4 w-4" /> Manage
                      </Button>
                    )}
                    {canWrite && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setImportTarget(item.name)}
                      >
                        <Upload className="h-4 w-4" /> Import
                      </Button>
                    )}
                    {canWrite && allowLocalSecrets && !!item.users?.length && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setPasswordTarget(item)}
                      >
                        <KeyRound className="h-4 w-4" /> Password
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete database ${item.name}`}
                      className="opacity-60 transition-opacity hover:opacity-100"
                      onClick={() => act({ action: "delete", name: item.name })}
                    >
                      <Trash2 className="h-4 w-4 text-red-500 hover:text-red-600" />
                    </Button>
                  </div>
                </div>
              ))}
              {!data.items?.length && (
                <p className="text-sm text-slate-400">No databases yet.</p>
              )}
            </div>
          </section>
          {openForm === "database" && (
            <FormModal
              title="Create database"
              onClose={() => setOpenForm(null)}
            >
              <form
                className="space-y-4"
                onSubmit={async (e) => {
                  if (await submit("add", e)) setOpenForm(null);
                }}
              >
                <h2 className="font-bold">Add database</h2>
                <div>
                  <Label>Database name</Label>
                  <Input
                    name="name"
                    pattern="[A-Za-z][A-Za-z0-9-]{1,49}"
                    title="Start with a letter; use only letters, numbers, and hyphens"
                    defaultValue={`${domain.split(".")[0].replace(/[^a-z0-9]/gi, "-")}-db`}
                    required
                  />
                </div>
                <div>
                  <Label>User name</Label>
                  <Input
                    name="username"
                    pattern="[A-Za-z][A-Za-z0-9-]{2,31}"
                    title="Start with a letter; use only letters, numbers, and hyphens"
                    defaultValue={`${domain.split(".")[0].replace(/[^a-z0-9]/gi, "-")}-user`}
                    required
                  />
                </div>
                <div>
                  <Label>Password</Label>
                  <Input
                    name="password"
                    type="password"
                    minLength={12}
                    required
                  />
                </div>
                {feedback}
                <Button disabled={busy}>
                  <Plus className="h-4 w-4" /> Create database
                </Button>
              </form>
            </FormModal>
          )}
          {importTarget && (
            <DatabaseImportDialog
              endpoint={`/api/sites/${encodeURIComponent(domain)}/sections/databases`}
              database={importTarget}
              onClose={() => setImportTarget(null)}
              onImported={() => router.refresh()}
            />
          )}
          {passwordTarget && (
            <DatabasePasswordDialog
              endpoint={`/api/sites/${encodeURIComponent(domain)}/sections/databases`}
              database={passwordTarget.name}
              users={passwordTarget.users ?? []}
              onClose={() => setPasswordTarget(null)}
            />
          )}
        </div>
      );

    if (section === "certificates") {
      const items = data.items as CertificateItem[];
      // CloudPanel's self-signed placeholders are not trusted installed SSL.
      const validItems = Array.isArray(items)
        ? items.filter(
            (item) =>
              !["1", "self-signed"].includes(String(item.type).toLowerCase()),
          )
        : [];
      const activeItems = validItems.filter((item) => item.default);
      const historyItems = validItems.filter((item) => !item.default);
      const renderCertificate = (item: CertificateItem) => (
        <div
          key={item.id}
          className={`group flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 transition-all hover:shadow-sm ${item.default ? "border-emerald-200/70 bg-emerald-50/40" : "border-slate-200/60 bg-white/50 hover:bg-white"}`}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <KeyRound
                className={`h-4 w-4 ${item.default ? "text-emerald-600" : "text-red-500"}`}
              />
              <b className="truncate">{item.domains?.join(", ")}</b>
              {item.type && (
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  {item.type}
                </span>
              )}
            </div>
            <p className="mt-2 text-xs text-slate-500">
              Expires {item.expiresAt || "unknown"}
            </p>
          </div>
          {item.default ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-600/20">
              <CheckCircle2 className="h-3.5 w-3.5" /> Active
            </span>
          ) : displayOnly ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600 ring-1 ring-inset ring-slate-500/20">
              <Ban className="h-3.5 w-3.5" /> Inactive
            </span>
          ) : (
            <div className="flex shrink-0 items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-600 ring-1 ring-inset ring-red-600/20">
                <Ban className="h-3.5 w-3.5" /> Inactive
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => act({ action: "set-default", id: item.id })}
              >
                Activate
              </Button>
            </div>
          )}
        </div>
      );
      return (
        <div className="grid gap-5">
          <section className={card}>
            {!displayOnly && (
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2 className="font-bold">Installed certificates</h2>
                <Button
                  size="sm"
                  onClick={() =>
                    setOpenForm(
                      openForm === "certificate" ? null : "certificate",
                    )
                  }
                >
                  <Shield className="h-4 w-4" /> Issue certificate
                </Button>
              </div>
            )}
            <div className="space-y-3">
              {displayOnly ? (
                <>
                  {activeItems.map(renderCertificate)}
                  {validItems.length > 0 && activeItems.length === 0 && (
                    <p className="text-sm text-amber-700">
                      No active certificate.
                    </p>
                  )}
                  {historyItems.length > 0 && (
                    <details className="rounded-xl border border-slate-200 p-4">
                      <summary className="cursor-pointer font-medium text-slate-700">
                        Certificate history ({historyItems.length})
                      </summary>
                      <div className="mt-4 space-y-3">
                        {historyItems.map(renderCertificate)}
                      </div>
                    </details>
                  )}
                </>
              ) : (
                validItems.map(renderCertificate)
              )}
              {validItems.length === 0 && (
                <EmptyState title="No certificates installed" />
              )}
            </div>
          </section>
          {!displayOnly && openForm === "certificate" && (
            <FormModal
              title="Issue certificate"
              onClose={() => setOpenForm(null)}
            >
              <form
                className="space-y-4"
                onSubmit={(e) => submit("lets-encrypt", e)}
              >
                <h2 className="font-bold">Let&apos;s Encrypt</h2>
                <p className="text-sm text-slate-500">
                  Issue or renew a trusted certificate. The primary domain (
                  <b>{domain}</b>) is always included.
                </p>
                <div>
                  <Label>Alternative names</Label>
                  <Input
                    name="subjectAlternativeName"
                    placeholder="www.example.com,api.example.com"
                    defaultValue={certAlternativeNames(domain).join(",")}
                  />
                </div>
                {feedback}
                <Button disabled={busy}>
                  <Shield className="h-4 w-4" /> Issue certificate
                </Button>
              </form>
            </FormModal>
          )}
        </div>
      );
    }

    if (section === "security")
      return (
        <div className="grid gap-5 md:grid-cols-2">
          {[
            {
              key: "blockedIps",
              title: "Blocked IPs",
              description: "IP addresses denied at the web server.",
              add: "add-ip",
              del: "delete-ip",
              placeholder: "203.0.113.4",
              icon: Ban,
            },
            {
              key: "blockedBots",
              title: "Blocked bots",
              description: "User agents prevented from accessing the site.",
              add: "add-bot",
              del: "delete-bot",
              placeholder: "BadBot",
              icon: Bot,
            },
          ].map((x) => (
            <section key={x.key} className={card}>
              <div className="flex items-start justify-between gap-3">
                <div className="flex gap-3">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-red-50 text-red-600">
                    <x.icon className="h-5 w-5" />
                  </span>
                  <div>
                    <h2 className="font-bold">{x.title}</h2>
                    <p className="mt-0.5 text-sm text-slate-500">
                      {x.description}
                    </p>
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setOpenForm(x.key)}
                >
                  <Plus className="h-4 w-4" /> Add
                </Button>
              </div>
              <div className="mt-5 space-y-2">
                {((data[x.key] as string[] | undefined) ?? []).map((v) => (
                  <div
                    key={v}
                    className="group flex items-center justify-between rounded-lg border border-slate-200/60 bg-slate-50/50 p-3 text-sm transition-all hover:bg-white hover:shadow-sm"
                  >
                    <code>{v}</code>
                    <button
                      aria-label={`Remove ${v}`}
                      className="opacity-60 transition-opacity hover:opacity-100"
                      onClick={() => act({ action: x.del, value: v })}
                    >
                      <Trash2 className="h-4 w-4 text-red-500" />
                    </button>
                  </div>
                ))}
                {!((data[x.key] as string[] | undefined) ?? []).length && (
                  <EmptyState title="No entries configured" />
                )}
              </div>
              {openForm === x.key && (
                <FormModal
                  title={`Add to ${x.title}`}
                  onClose={() => setOpenForm(null)}
                >
                  <form
                    className="space-y-4"
                    onSubmit={(event) => {
                      submit(x.add, event);
                      setOpenForm(null);
                    }}
                  >
                    <div>
                      <Label>Value</Label>
                      <Input
                        name="value"
                        placeholder={x.placeholder}
                        autoFocus
                        required
                      />
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setOpenForm(null)}
                      >
                        Cancel
                      </Button>
                      <Button disabled={busy}>
                        <Plus className="h-4 w-4" /> Add entry
                      </Button>
                    </div>
                  </form>
                </FormModal>
              )}
            </section>
          ))}
          <section className={card}>
            <div className="flex items-start justify-between gap-4">
              <div className="flex gap-3">
                <span
                  className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${data.basicAuth?.active ? "bg-emerald-50 text-emerald-600" : "bg-slate-100 text-slate-500"}`}
                >
                  <LockKeyhole className="h-5 w-5" />
                </span>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="font-bold">Basic authentication</h2>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-semibold ${data.basicAuth?.active ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"}`}
                    >
                      {data.basicAuth?.active ? "Enabled" : "Disabled"}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    Require a username and password before serving the site.
                  </p>
                  {data.basicAuth?.active && (
                    <p className="mt-2 text-xs text-slate-400">
                      User: {data.basicAuth.username}
                    </p>
                  )}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setOpenForm("basic-auth")}
              >
                Configure
              </Button>
            </div>
            {openForm === "basic-auth" && (
              <FormModal
                title="Basic authentication"
                onClose={() => setOpenForm(null)}
              >
                <form
                  className="space-y-4"
                  onSubmit={(event) => {
                    submit("basic-auth", event);
                    setOpenForm(null);
                  }}
                >
                  <label className="flex items-center gap-3 rounded-xl border border-slate-200 p-4 text-sm font-medium">
                    <input
                      name="active"
                      type="checkbox"
                      value="true"
                      defaultChecked={data.basicAuth?.active}
                      className="h-4 w-4"
                    />
                    Enable password protection
                  </label>
                  <div>
                    <Label>User name</Label>
                    <Input
                      name="username"
                      defaultValue={data.basicAuth?.username}
                      required
                    />
                  </div>
                  <div>
                    <Label>New password</Label>
                    <Input
                      name="password"
                      type="password"
                      placeholder={
                        data.basicAuth?.active
                          ? "Leave blank to keep current password"
                          : "Enter a strong password"
                      }
                    />
                  </div>
                  {feedback}
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setOpenForm(null)}
                    >
                      Cancel
                    </Button>
                    <Button disabled={busy}>Save protection</Button>
                  </div>
                </form>
              </FormModal>
            )}
          </section>
          <section className={card}>
            <div className="flex items-start justify-between gap-4">
              <div className="flex gap-3">
                <span
                  className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${data.cloudflareOnly ? "bg-blue-50 text-blue-600" : "bg-slate-100 text-slate-500"}`}
                >
                  <Cloud className="h-5 w-5" />
                </span>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="font-bold">Cloudflare-only traffic</h2>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-semibold ${data.cloudflareOnly ? "bg-blue-50 text-blue-700" : "bg-slate-100 text-slate-500"}`}
                    >
                      {data.cloudflareOnly ? "Enabled" : "Disabled"}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    Reject requests that do not originate from Cloudflare&apos;s
                    published networks.
                  </p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(data.cloudflareOnly)}
                disabled={busy}
                onClick={() =>
                  act({ action: "cloudflare", enabled: !data.cloudflareOnly })
                }
                className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${data.cloudflareOnly ? "bg-panel-600" : "bg-slate-300"}`}
              >
                <span
                  className={`absolute left-1 top-1 h-5 w-5 rounded-full bg-white shadow transition-transform ${data.cloudflareOnly ? "translate-x-5" : "translate-x-0"}`}
                />
              </button>
            </div>
          </section>
          <div className="md:col-span-2">{feedback}</div>
        </div>
      );

    if (section === "users")
      return (
        <div className="grid gap-5 md:grid-cols-2">
          <section className={`${card} md:col-span-2`}>
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <KeyRound className="h-5 w-5 text-panel-600" />
                  <h2 className="font-bold">Deployment key pair</h2>
                </div>
                <p className="mt-1 text-sm text-slate-500">
                  Use this public key with GitHub, GitLab, or another remote
                  server.
                </p>
              </div>
              {!data.keyPair?.exists && (
                <Button
                  disabled={busy}
                  onClick={() => act({ action: "generate-keypair" })}
                >
                  {busy ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <KeyRound className="h-4 w-4" />
                  )}{" "}
                  Generate Ed25519 key
                </Button>
              )}
            </div>
            {data.keyPair?.exists ? (
              <div className="mt-5 grid gap-4 lg:grid-cols-2">
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <Label>Public key</Label>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        await navigator.clipboard.writeText(
                          data.keyPair?.publicKey ?? "",
                        );
                        toast.success("Public key copied");
                      }}
                    >
                      <Copy className="h-4 w-4" /> Copy
                    </Button>
                  </div>
                  <code className="block break-all rounded-lg bg-white p-3 text-xs leading-5 text-slate-700">
                    {data.keyPair.publicKey}
                  </code>
                  <p className="mt-2 break-all text-xs text-slate-400">
                    {data.keyPair.fingerprint}
                  </p>
                </div>
                <div className="rounded-xl border border-amber-200/70 bg-amber-50/50 p-4">
                  <div className="mb-2 flex items-center gap-2">
                    <EyeOff className="h-4 w-4 text-amber-600" />
                    <Label>Private key preview</Label>
                  </div>
                  <pre className="overflow-hidden whitespace-pre-wrap rounded-lg bg-slate-900 p-3 text-xs leading-5 text-slate-400">
                    {data.keyPair.privateKeyMasked}
                  </pre>
                  <p className="mt-2 text-xs text-amber-700">
                    Only the opening and closing lines are shown. The complete
                    private key is never sent to the browser.
                  </p>
                </div>
              </div>
            ) : (
              <EmptyState
                className="mt-5"
                title={
                  <>
                    No deployment key has been generated for{" "}
                    <b>{data.primary}</b>.
                  </>
                }
              />
            )}
          </section>
          <section className={card}>
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-bold">SSH users</h2>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setOpenForm(openForm === "ssh" ? null : "ssh")}
              >
                <Plus className="h-4 w-4" /> Add user
              </Button>
            </div>
            <p className="my-3 text-sm">
              Primary: <b>{data.primary}</b>
            </p>
            {(data.ssh ?? []).map((u) => (
              <div
                key={u}
                className="group -mx-2 flex justify-between rounded-lg border-t border-slate-100 px-2 py-3 transition-colors hover:bg-slate-50/50"
              >
                {u}
                <button
                  className="opacity-0 transition-opacity group-hover:opacity-100"
                  onClick={() => act({ action: "delete-ssh", username: u })}
                >
                  <Trash2 className="h-4 w-4 text-red-500" />
                </button>
              </div>
            ))}
            {openForm === "ssh" && (
              <FormModal title="Add SSH user" onClose={() => setOpenForm(null)}>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    submit("add-ssh", e);
                    setOpenForm(null);
                  }}
                >
                  <Input name="username" placeholder="SSH user" required />
                  <Input
                    name="password"
                    type="password"
                    placeholder="Password"
                    required
                  />
                  <textarea
                    name="sshKeys"
                    className="w-full rounded-lg border p-3 text-sm"
                    placeholder="Optional public key"
                  />
                  <Button>
                    <Plus className="h-4 w-4" /> Add SSH user
                  </Button>
                </form>
              </FormModal>
            )}
          </section>
          <section className={card}>
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="font-bold">FTP users</h2>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setOpenForm(openForm === "ftp" ? null : "ftp")}
              >
                <Plus className="h-4 w-4" /> Add user
              </Button>
            </div>
            {(data.ftp ?? []).map((u) => (
              <div
                key={u.username}
                className="group -mx-2 flex justify-between rounded-lg border-b border-slate-100 px-2 py-3 transition-colors hover:bg-slate-50/50"
              >
                <div>
                  {u.username}
                  <p className="text-xs text-slate-400">{u.home}</p>
                </div>
                <button
                  className="opacity-0 transition-opacity group-hover:opacity-100"
                  onClick={() =>
                    act({ action: "delete-ftp", username: u.username })
                  }
                >
                  <Trash2 className="h-4 w-4 text-red-500" />
                </button>
              </div>
            ))}
            {openForm === "ftp" && (
              <FormModal title="Add FTP user" onClose={() => setOpenForm(null)}>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    submit("add-ftp", e);
                    setOpenForm(null);
                  }}
                >
                  <Input name="username" placeholder="FTP user" required />
                  <Input
                    name="password"
                    type="password"
                    placeholder="Password"
                    required
                  />
                  <Input
                    name="homeDirectory"
                    placeholder="Home directory"
                    defaultValue={`/home/${data.primary ?? ""}`}
                  />
                  <Button>
                    <Plus className="h-4 w-4" /> Add FTP user
                  </Button>
                </form>
              </FormModal>
            )}
            {feedback}
          </section>
        </div>
      );

    if (section === "file-manager")
      return (
        <FileManager
          domain={domain}
          initialData={data as FileManagerData}
          canWrite={canWrite}
        />
      );

    if (section === "cron-jobs")
      return (
        <CronManager
          domain={domain}
          initialData={data as CronData}
          canWrite={canWrite}
        />
      );

    if (section === "logs")
      return (
        <LogsManager
          domain={domain}
          initialData={data as LogsData}
          canWrite={canWrite}
        />
      );
    return null;
  }

  return (
    <>
      {renderContent()}
      {confirmAction && (
        <ConfirmDialog
          title={confirmAction.title}
          message={confirmAction.message}
          confirmationPhrase={confirmAction.confirmationPhrase}
          onConfirm={confirmAction.onConfirm}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </>
  );
}

function FormModal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog
      title={title}
      description="Review the details before continuing."
      onClose={onClose}
      size="lg"
    >
      {children}
    </Dialog>
  );
}
