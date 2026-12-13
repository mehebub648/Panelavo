"use client";

import React, { useEffect, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Download,
  KeyRound,
  LoaderCircle,
  Plug,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { CloudPanelUser, PanelRole } from "@/types/cloudpanel";
import type { PublicMcpConnection } from "@/server/mcp/oauth";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CopyValue } from "@/components/ui/copy-value";

export function mcpAccessSummary(role: PanelRole | undefined) {
  if (role === "super-admin")
    return {
      title: "All websites and repairs",
      detail: "All websites, including host-level website repairs.",
    };
  if (role === "manager")
    return {
      title: "All websites",
      detail: "All websites, without user management or panel settings.",
    };
  if (role === "admin")
    return {
      title: "Your websites",
      detail: "Websites assigned to you and websites you create.",
    };
  return {
    title: "Assigned websites",
    detail: "The websites assigned to you, with view-only access.",
  };
}

function formatDate(value: string | number | undefined) {
  if (!value) return "Not used yet";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
}

function NumberedStep({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-panel-100 text-xs font-bold text-panel-700">
        {number}
      </span>
      <div className="min-w-0 pt-0.5">
        <p className="text-sm font-semibold text-slate-800">{title}</p>
        <div className="mt-1 text-sm leading-6 text-slate-500">{children}</div>
      </div>
    </li>
  );
}

export function McpSetupGuide({
  user,
  initialConnections,
  apiBase = "/api/profile/mcp-connections",
  pluginDownloadUrl = "/api/profile/panelavo-plugin",
}: {
  user: CloudPanelUser;
  initialConnections: PublicMcpConnection[];
  apiBase?: string;
  pluginDownloadUrl?: string;
}) {
  const [connections, setConnections] = useState(initialConnections);
  const [disconnecting, setDisconnecting] =
    useState<PublicMcpConnection | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState<"openai" | "claude" | null>(
    null,
  );
  const [pluginServerUrl, setPluginServerUrl] = useState("");
  const access = mcpAccessSummary(user.panelRole);
  const prompts = [
    "Show my connected Panelavo servers and the websites on each one.",
    "Check example.com and explain any deployment blockers. Do not change anything yet.",
    "Create an on-server backup of example.com, then deploy its recommended plan.",
    "Verify the app, configured port, proxy, and public website for example.com.",
  ];

  useEffect(() => {
    setPluginServerUrl(
      new URL("/connect/openai/mcp", window.location.origin).toString(),
    );
  }, []);

  const claudeCodeCommand = pluginServerUrl
    ? `claude mcp add --transport http panelavo ${pluginServerUrl}`
    : "";

  async function downloadPlugin(client: "openai" | "claude") {
    setDownloading(client);
    try {
      const url =
        client === "claude"
          ? `${pluginDownloadUrl}${pluginDownloadUrl.includes("?") ? "&" : "?"}client=claude`
          : pluginDownloadUrl;
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(
          result?.error?.message ||
            "The Panelavo plugin package is not available on this panel.",
        );
      }
      const href = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download =
        client === "claude"
          ? "panelavo-claude-plugin.zip"
          : "panelavo-plugin.zip";
      anchor.click();
      URL.revokeObjectURL(href);
      toast.success(
        client === "claude"
          ? "Panelavo Claude Code plugin downloaded"
          : "Panelavo plugin downloaded",
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "The Panelavo plugin package could not be downloaded.",
      );
    } finally {
      setDownloading(null);
    }
  }

  async function disconnect() {
    if (!disconnecting) return;
    setBusy(true);
    try {
      const response = await fetch(apiBase, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: disconnecting.id }),
      });
      const result = await response.json();
      if (!result.success)
        throw new Error(
          result.error?.message || "The assistant could not be disconnected.",
        );
      setConnections((current) =>
        Array.isArray(result.data)
          ? result.data
          : current.filter((item) => item.id !== disconnecting.id),
      );
      toast.success("AI assistant disconnected");
      setDisconnecting(null);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "The assistant could not be disconnected.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <section className="overflow-hidden rounded-2xl border border-panel-100 bg-gradient-to-br from-panel-50 via-white to-indigo-50 shadow-card">
        <div className="grid gap-6 p-5 sm:p-7 lg:grid-cols-[1fr_auto] lg:items-center">
          <div className="flex items-start gap-4">
            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-panel-600 text-white shadow-sm">
              <Bot className="h-6 w-6" />
            </span>
            <div>
              <h2 className="text-2xl font-bold tracking-tight text-ink">
                Add Panelavo to ChatGPT or Claude
              </h2>
              <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-600">
                Connect ChatGPT, Codex, Claude or Claude Code, then sign in to
                your servers in your browser. Your Panelavo password and access
                tokens never need to be pasted into chat.
              </p>
            </div>
          </div>
          <div className="rounded-2xl border border-white/80 bg-white/80 p-4 shadow-sm backdrop-blur">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              Your access
            </p>
            <p className="mt-1 flex items-center gap-2 font-bold text-ink">
              <ShieldCheck className="h-4 w-4 text-panel-600" /> {access.title}
            </p>
            <p className="mt-1 max-w-xs text-xs leading-5 text-slate-500">
              {access.detail}
            </p>
          </div>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
        <div className="border-b border-slate-200/70 px-5 py-4 sm:px-6">
          <h3 className="flex items-center gap-2 font-bold text-ink">
            <Plug className="h-4 w-4 text-panel-600" /> Connect ChatGPT
          </h3>
          <p className="mt-1 text-sm text-slate-500">
            Install once, then connect the servers you want to manage.
          </p>
        </div>
        <div className="grid gap-6 p-5 sm:p-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
          <ol className="space-y-5">
            <NumberedStep number={1} title="Install Panelavo">
              Open the plugin in ChatGPT and choose <b>Install</b>. If it is
              already installed, continue to Connect.
              <div className="mt-3">
                <Button asChild>
                  <a
                    href="https://chatgpt.com/plugins/plugins_6ad50276c7f481918f92695de84dc6e7"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Plug className="h-4 w-4" /> Open Panelavo plugin
                  </a>
                </Button>
              </div>
              <p className="mt-2 text-xs leading-5 text-slate-400">
                The plugin is currently private. Use a ChatGPT account with
                access, or use manual setup under Advanced below.
              </p>
            </NumberedStep>
            <NumberedStep number={2} title="Connect your servers">
              Choose <b>Connect</b> in ChatGPT. On the secure browser page, add
              each Panelavo server, sign in with your usual account, and approve
              the connection. Return to ChatGPT to start using Panelavo.
            </NumberedStep>
          </ol>
          <div className="max-w-sm rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 text-sm leading-6 text-emerald-800">
            <p className="font-semibold">Uses live Panelavo permissions</p>
            <p className="mt-1">
              Each server checks your current role and website assignments on
              every request. Existing compatible browser connections and access
              grants keep working until they expire or you disconnect them.
            </p>
          </div>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
        <div className="border-b border-slate-200/70 px-5 py-4 sm:px-6">
          <h3 className="flex items-center gap-2 font-bold text-ink">
            <Sparkles className="h-4 w-4 text-panel-600" /> Connect Claude
          </h3>
          <p className="mt-1 text-sm text-slate-500">
            Claude and Claude Code use the same secure address and browser
            sign-in. Nothing secret is pasted into Claude.
          </p>
        </div>
        <div className="grid gap-6 p-5 sm:p-6 lg:grid-cols-2">
          <div className="min-w-0">
            <h4 className="flex items-center gap-2 font-semibold text-slate-800">
              <Bot className="h-4 w-4 text-panel-600" /> Claude on the web,
              desktop or mobile
            </h4>
            <ol className="mt-3 space-y-4">
              <NumberedStep number={1} title="Add a custom connector">
                In Claude, open <b>Settings → Connectors</b> and choose{" "}
                <b>Add custom connector</b>. Name it Panelavo and paste this
                address:
                <div className="mt-2">
                  {pluginServerUrl ? (
                    <CopyValue
                      value={pluginServerUrl}
                      className="hover:border-panel-300 w-full justify-between rounded-xl border border-slate-200 bg-white p-3 font-mono text-xs text-slate-700"
                    >
                      {pluginServerUrl}
                    </CopyValue>
                  ) : (
                    <p className="text-xs text-slate-400">
                      Preparing the secure server address…
                    </p>
                  )}
                </div>
              </NumberedStep>
              <NumberedStep number={2} title="Connect your servers">
                Choose <b>Connect</b>. On the secure browser page, add each
                Panelavo server, sign in with your usual account, and approve
                the connection. Then enable Panelavo in a chat&apos;s tools
                menu.
              </NumberedStep>
            </ol>
            <p className="mt-3 text-xs leading-5 text-slate-400">
              On Team and Enterprise plans an owner may need to add the
              connector for the organization first.
            </p>
          </div>
          <div className="min-w-0">
            <h4 className="flex items-center gap-2 font-semibold text-slate-800">
              <Terminal className="h-4 w-4 text-panel-600" /> Claude Code
            </h4>
            <ol className="mt-3 space-y-4">
              <NumberedStep number={1} title="Add Panelavo">
                Run this in your terminal:
                <div className="mt-2">
                  {claudeCodeCommand ? (
                    <CopyValue
                      value={claudeCodeCommand}
                      className="hover:border-panel-300 w-full justify-between rounded-xl border border-slate-200 bg-white p-3 font-mono text-xs text-slate-700"
                    >
                      {claudeCodeCommand}
                    </CopyValue>
                  ) : (
                    <p className="text-xs text-slate-400">
                      Preparing the command…
                    </p>
                  )}
                </div>
              </NumberedStep>
              <NumberedStep number={2} title="Sign in">
                In Claude Code, run <code>/mcp</code>, choose{" "}
                <b>panelavo</b>, then <b>Authenticate</b> and complete the
                browser sign-in.
              </NumberedStep>
            </ol>
            <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6 text-slate-500">
              <p className="font-semibold text-slate-800">
                Or install the Claude Code plugin
              </p>
              <p className="mt-1">
                The plugin adds the same connection plus Panelavo&apos;s
                deployment and safety guidance. Unzip it, then in Claude Code
                run <code>/plugin marketplace add ./panelavo-claude</code> and{" "}
                <code>/plugin install panelavo@panelavo-local</code>.
              </p>
              <div className="mt-3">
                <Button
                  type="button"
                  variant="outline"
                  disabled={downloading !== null}
                  onClick={() => void downloadPlugin("claude")}
                >
                  {downloading === "claude" ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" />
                  )}
                  Download Claude Code plugin
                </Button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <details className="rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-4 font-semibold text-slate-700 sm:px-6">
          <Download className="h-4 w-4 text-panel-600" /> Advanced: manual MCP
          setup and local plugin
        </summary>
        <div className="space-y-6 border-t border-slate-200/70 px-5 py-5 text-sm leading-6 text-slate-500 sm:px-6">
          <div>
            <h4 className="font-semibold text-slate-800">Manual ChatGPT setup</h4>
            <p className="mt-1">
              If the plugin is unavailable to your ChatGPT account, open ChatGPT
              Plugins and choose <b>Add custom MCP server</b>. Name it Panelavo,
              paste this address, and choose <b>OAuth</b>. If asked, choose
              dynamic registration. Create and install your private plugin,
              then choose Connect and complete the browser sign-in.
            </p>
            <div className="mt-3">
              {pluginServerUrl ? (
                <CopyValue
                  value={pluginServerUrl}
                  className="hover:border-panel-300 w-full justify-between rounded-xl border border-slate-200 bg-white p-3 font-mono text-xs text-slate-700"
                >
                  {pluginServerUrl}
                </CopyValue>
              ) : (
                <p className="text-xs text-slate-400">
                  Preparing the secure server address…
                </p>
              )}
            </div>
          </div>
          <div>
            <h4 className="font-semibold text-slate-800">
              Codex desktop or local plugin
            </h4>
            <p>
              Download this portable package for Codex desktop or a local plugin
              marketplace. For ChatGPT on the web, use Install → Connect above or
              the manual setup in this section.
            </p>
            <div className="mt-4">
              <Button
                type="button"
                disabled={downloading !== null}
                onClick={() => void downloadPlugin("openai")}
              >
                {downloading === "openai" ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                Download local plugin package
              </Button>
            </div>
            <p className="mt-2 text-xs leading-5 text-slate-400">
              Panelavo verifies that this panel&apos;s hosted connection service
              is enabled before creating the ZIP.
            </p>
          </div>
        </div>
      </details>

      <section className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md sm:p-6">
        <h3 className="flex items-center gap-2 font-bold text-ink">
          <Server className="h-4 w-4 text-panel-600" /> How Panelavo keeps
          deployments aligned
        </h3>
        <div className="mt-4 grid gap-3 md:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6 text-slate-600">
            <b className="text-slate-800">Site ID and port</b>
            <p className="mt-1">
              A new app defaults to the same port as its site ID: site 20004
              starts on port 20004. Existing sites keep their current CloudPanel
              upstream unless you explicitly change it.
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6 text-slate-600">
            <b className="text-slate-800">App binding</b>
            <p className="mt-1">
              Apps read PORT and listen on 127.0.0.1. Docker publishes only the
              configured host port on 127.0.0.1. A custom upstream is an
              exceptional fallback.
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6 text-slate-600">
            <b className="text-slate-800">Safe verification</b>
            <p className="mt-1">
              The plugin checks permissions, backups, app health, listener
              ownership, proxy response, and the public website, and reports
              verification warnings separately from application health.
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md sm:p-6">
        <h3 className="flex items-center gap-2 font-bold text-ink">
          <Plug className="h-4 w-4 text-panel-600" /> Try asking
        </h3>
        <p className="mt-1 text-sm text-slate-500">
          Replace example.com with one of your websites.
        </p>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {prompts.map((prompt) => (
            <CopyValue
              key={prompt}
              value={prompt}
              className="hover:border-panel-300 w-full justify-between rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6 text-slate-700 hover:bg-panel-50/50"
            >
              {prompt}
            </CopyValue>
          ))}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
        <div className="flex items-start gap-3 border-b border-slate-200/70 px-5 py-4 sm:px-6">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-panel-50 text-panel-600">
            <KeyRound className="h-4 w-4" />
          </span>
          <div>
            <h3 className="font-bold text-ink">Existing AI connections</h3>
            <p className="mt-0.5 text-sm text-slate-500">
              Existing compatible connections remain available. Disconnect only
              the access you no longer want.
            </p>
          </div>
        </div>
        {connections.length ? (
          <div className="divide-y divide-slate-100">
            {connections.map((connection) => (
              <article
                key={connection.id}
                className="flex flex-col gap-4 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6"
              >
                <div className="min-w-0">
                  <p className="flex items-center gap-2 font-semibold text-slate-800">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                    <span className="truncate">
                      {connection.clientName || "AI assistant"}
                    </span>
                  </p>
                  <p className="mt-1 text-xs leading-5 text-slate-500">
                    {connection.kind === "personal-token"
                      ? "Existing access grant"
                      : "Browser sign-in"}{" "}
                    · Connected {formatDate(connection.createdAt)} · Last used{" "}
                    {formatDate(connection.lastUsedAt)} · Expires{" "}
                    {formatDate(connection.expiresAt)}
                  </p>
                  <p className="text-xs leading-5 text-slate-400">
                    Current access: {access.title.toLowerCase()}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-red-600 hover:bg-red-50"
                  onClick={() => setDisconnecting(connection)}
                >
                  <Trash2 className="h-4 w-4" /> Disconnect
                </Button>
              </article>
            ))}
          </div>
        ) : (
          <div className="px-5 py-10 text-center sm:px-6">
            <Plug className="mx-auto h-8 w-8 text-slate-300" />
            <p className="mt-3 font-semibold text-slate-700">
              No existing AI connections
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Connect Panelavo in ChatGPT or Claude above, then complete the
              browser sign-in.
            </p>
          </div>
        )}
      </section>

      {disconnecting ? (
        <ConfirmDialog
          title={`Disconnect ${disconnecting.clientName || "this assistant"}?`}
          message="It will stop working immediately. Your Panelavo account and websites will not be changed."
          confirmText={busy ? "Disconnecting…" : "Disconnect"}
          onCancel={() => {
            if (!busy) setDisconnecting(null);
          }}
          onConfirm={() => {
            if (!busy) void disconnect();
          }}
        />
      ) : null}
    </div>
  );
}
