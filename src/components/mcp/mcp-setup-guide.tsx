"use client";

import React, { useEffect, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Download,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  MessageSquare,
  Plug,
  Server,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { CloudPanelUser, PanelRole } from "@/types/cloudpanel";
import type { PublicMcpConnection } from "@/server/mcp/oauth";
import { ConnectApps } from "@/components/mcp/connect-apps";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardBody,
  CardHeader,
  CardSection,
  CollapsibleCard,
} from "@/components/ui/card";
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

/** AI apps connect to the Panelavo account, which reaches all its servers. */
export const ACCOUNT_MCP_URL = "https://panelavo.cloud/mcp";
const ACCOUNT_SERVERS_URL = "https://panelavo.cloud/chatgpt#permissions";

function formatDate(value: string | number | undefined) {
  if (!value) return "Not used yet";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
}

export function McpSetupGuide({
  user,
  initialConnections,
  mcpUrl = "",
  apiBase = "/api/profile/mcp-connections",
  pluginDownloadUrl = "/api/profile/panelavo-plugin",
  accountConnectUrl = "https://panelavo.cloud/connect",
}: {
  user: CloudPanelUser;
  initialConnections: PublicMcpConnection[];
  mcpUrl?: string;
  apiBase?: string;
  pluginDownloadUrl?: string;
  accountConnectUrl?: string;
}) {
  const [connections, setConnections] = useState(initialConnections);
  const [disconnecting, setDisconnecting] =
    useState<PublicMcpConnection | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState<"openai" | "claude" | null>(
    null,
  );
  // Only known in the browser; the server sends `mcpUrl` when it can.
  const [origin, setOrigin] = useState("");
  const access = mcpAccessSummary(user.panelRole);
  const prompts = [
    "Show my websites and tell me if any of them has a problem.",
    "example.com does not open. Find out why and fix it.",
    "Back up example.com, then deploy the newest version.",
    "Put this project online as a new website.",
  ];

  useEffect(() => setOrigin(window.location.origin), []);

  const address = mcpUrl || (origin && `${origin}/mcp`);
  const gatewayUrl = origin && `${origin}/connect/openai/mcp`;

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
      <Card>
        <CardHeader
          icon={Bot}
          title="Connect an AI app"
          description="Your AI app connects to your Panelavo account, not to this one server. It can use every server on the account, and you choose which. You sign in in your browser; no password or token goes into the app."
        />
        <ol className="grid gap-3 border-b border-slate-100 px-5 py-4 text-sm leading-6 text-slate-600 sm:px-6 md:grid-cols-3">
          <li className="flex gap-2.5">
            <Server
              className="mt-1 h-4 w-4 shrink-0 text-panel-600"
              aria-hidden="true"
            />
            <span>
              <b className="text-slate-800">Add this server</b> to your
              Panelavo account, if it is not there yet.{" "}
              <a
                className="font-semibold text-panel-700 underline underline-offset-2"
                href={accountConnectUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Add server
              </a>
            </span>
          </li>
          <li className="flex gap-2.5">
            <Download
              className="mt-1 h-4 w-4 shrink-0 text-panel-600"
              aria-hidden="true"
            />
            <span>
              <b className="text-slate-800">Install the Panelavo plugin</b> in
              your AI app with the steps below, then sign in to your Panelavo
              account.
            </span>
          </li>
          <li className="flex gap-2.5">
            <ShieldCheck
              className="mt-1 h-4 w-4 shrink-0 text-panel-600"
              aria-hidden="true"
            />
            <span>
              <b className="text-slate-800">All servers are included.</b>{" "}
              <a
                className="font-semibold text-panel-700 underline underline-offset-2"
                href={ACCOUNT_SERVERS_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                Choose servers
              </a>{" "}
              to leave some out.
            </span>
          </li>
        </ol>
        <ConnectApps
          url={ACCOUNT_MCP_URL}
          download={{
            onDownload: (client) => void downloadPlugin(client),
            busy: downloading !== null,
          }}
        />
        <div className="grid gap-4 border-t border-slate-100 px-5 py-5 text-sm leading-6 text-slate-600 sm:px-6 lg:grid-cols-3">
          <p className="flex gap-2.5">
            <ShieldCheck
              className="mt-1 h-4 w-4 shrink-0 text-panel-600"
              aria-hidden="true"
            />
            <span>
              <b className="text-slate-800">
                Your access here: {access.title}.
              </b>{" "}
              {access.detail} Changes to your role apply at once.
            </span>
          </p>
          <p className="flex gap-2.5">
            <MessageSquare
              className="mt-1 h-4 w-4 shrink-0 text-panel-600"
              aria-hidden="true"
            />
            <span>
              <b className="text-slate-800">Problems are reported for you.</b>{" "}
              When Panelavo fails or lacks something, the assistant submits a
              short report without your files or passwords. Tell it not to if
              you prefer.
            </span>
          </p>
          <p className="flex gap-2.5">
            <Plug
              className="mt-1 h-4 w-4 shrink-0 text-panel-600"
              aria-hidden="true"
            />
            <span>
              <b className="text-slate-800">One sign-in, every server.</b>{" "}
              Servers you add to your account later are included. Manage apps
              and servers in{" "}
              <a
                className="font-semibold text-panel-700 underline underline-offset-2"
                href="https://panelavo.cloud/chatgpt"
                target="_blank"
                rel="noopener noreferrer"
              >
                Panelavo Cloud
              </a>
              .
            </span>
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader
          icon={MessageSquare}
          title="Try asking"
          description="Replace example.com with one of your websites."
        />
        <CardBody className="grid gap-3 md:grid-cols-2">
          {prompts.map((prompt) => (
            <CopyValue
              key={prompt}
              value={prompt}
              className="w-full justify-between rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6 text-slate-700 hover:border-panel-300"
            >
              {prompt}
            </CopyValue>
          ))}
        </CardBody>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader
          icon={KeyRound}
          title="Connected apps"
          description="Disconnect an app to end its access at once."
        />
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
              No app is connected yet
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Connect one above. It appears here after you sign in.
            </p>
          </div>
        )}
      </Card>

      <CollapsibleCard
        icon={Download}
        title="Other ways to connect"
        description="Only this server without a Panelavo account, the Codex plugin package and the earlier connection service."
      >
        <CardSection
          title="Only this server"
          description="Without a Panelavo account, or while Panelavo Cloud is unavailable. Use this address in place of the account address in the steps above. The app then reaches this server only."
        >
          <div className="p-5 sm:px-6">
            {address ? (
              <CopyValue
                value={address}
                className="w-full justify-between rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700 hover:border-panel-300"
              >
                {address}
              </CopyValue>
            ) : null}
          </div>
        </CardSection>
        <CardSection
          title="Panelavo plugin in ChatGPT"
          description="A private plugin for accounts that were given access. Everyone else uses the steps above."
        >
          <div className="p-5 sm:px-6">
            <Button asChild variant="outline">
              <a
                href="https://chatgpt.com/plugins/plugins_6ad50276c7f481918f92695de84dc6e7"
                target="_blank"
                rel="noopener noreferrer"
              >
                Open Panelavo plugin
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
              </a>
            </Button>
          </div>
        </CardSection>
        <CardSection
          title="Earlier connection address"
          description="Apps connected through this address keep working. An administrator must have turned the service on."
        >
          <div className="p-5 sm:px-6">
            {gatewayUrl ? (
              <CopyValue
                value={gatewayUrl}
                className="w-full justify-between rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700 hover:border-panel-300"
              >
                {gatewayUrl}
              </CopyValue>
            ) : null}
          </div>
        </CardSection>
        <CardSection
          title="Codex plugin package"
          description="The Panelavo plugin for ChatGPT and Codex, with Panelavo's guides. It connects to your Panelavo account."
        >
          <div className="space-y-3 p-5 text-sm leading-6 text-slate-500 sm:px-6">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={downloading !== null}
                onClick={() => void downloadPlugin("openai")}
              >
                {downloading === "openai" ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                Download Codex plugin
              </Button>
            </div>
          </div>
        </CardSection>
      </CollapsibleCard>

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
