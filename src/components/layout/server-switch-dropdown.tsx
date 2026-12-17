"use client";

import { useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ChevronDown,
  ExternalLink,
  RefreshCw,
  Search,
  Server,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import type { PanelavoAccountServers } from "@/server/auth/panelavo-account-servers";

const itemClass =
  "flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 text-sm outline-none data-[highlighted]:bg-panel-50 data-[highlighted]:text-panel-800";

export function ServerSwitchDropdown({
  initialOpen = false,
}: {
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [data, setData] = useState<PanelavoAccountServers | null>(null);
  const [account, setAccount] = useState("");
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setData(null);
    void fetch(
      `/api/account/servers${account ? `?account=${encodeURIComponent(account)}` : ""}`,
      {
        cache: "no-store",
        signal: controller.signal,
      },
    )
      .then((response) => response.json())
      .then((result) => {
        if (!result.success)
          throw new Error(
            result.error?.message || "Could not load your servers. Try again.",
          );
        if (!controller.signal.aborted) setData(result.data);
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setError(
            reason instanceof Error
              ? reason.message
              : "Could not load your servers. Try again.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, account, refresh]);

  useEffect(() => {
    if (!open) return;
    const reload = () => setRefresh((value) => value + 1);
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [open]);

  const filtered = (data?.servers ?? []).filter((server) =>
    [
      server.serverIp,
      server.label,
      server.region,
      server.origin,
      server.localUsername,
    ].some((value) =>
      value?.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label="Switch server"
          className="flex w-full items-center gap-3 rounded-xl bg-panel-50 p-3 text-left text-panel-700 transition hover:bg-panel-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500"
        >
          <Server className="h-5 w-5 shrink-0 text-panel-600" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">Switch server</span>
            <span className="mt-0.5 block truncate text-xs text-slate-500">
              Your Panelavo account
            </span>
          </span>
          <ChevronDown className="h-4 w-4 shrink-0" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          side="top"
          sideOffset={8}
          collisionPadding={12}
          className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-2 shadow-card"
        >
          <DropdownMenu.Label className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink">
                Connected servers
              </span>
              <span className="block truncate text-xs font-normal text-slate-500">
                {data && "account" in data
                  ? data.account.username
                  : "Your Panelavo account"}
              </span>
            </span>
            <button
              type="button"
              aria-label="Refresh connected servers"
              disabled={loading}
              onClick={() => setRefresh((value) => value + 1)}
              className="rounded-lg p-2 text-slate-500 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </DropdownMenu.Label>
          {loading && (
            <p role="status" className="px-3 py-5 text-sm text-slate-500">
              Loading your servers…
            </p>
          )}
          {error && (
            <div className="space-y-3 px-3 py-4">
              <p role="alert" className="text-sm text-amber-800">
                {error}
              </p>
              <button
                type="button"
                onClick={() => setRefresh((value) => value + 1)}
                className="text-sm font-semibold text-panel-700"
              >
                Try again
              </button>
            </div>
          )}
          {data?.state === "ready" && (
            <>
              <div className="relative mx-2 my-2">
                <Search className="absolute left-3 top-3.5 h-4 w-4 text-slate-400" />
                <Input
                  aria-label="Search connected servers"
                  placeholder="Search by nickname, IP or region"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" && event.key !== "Tab")
                      event.stopPropagation();
                  }}
                  className="pl-9"
                />
              </div>
              {filtered.map((server) => {
                const serverIp = server.serverIp || "IP address unavailable";
                // Cloud sends the server's own nickname in `label`.
                const displayName = server.label || serverIp;
                return (
                  <DropdownMenu.Item key={server.id} asChild>
                    <a
                      href={
                        server.status === "active"
                          ? `${server.origin}/api/auth/panelavo/start?connection=${encodeURIComponent(server.id)}`
                          : `https://panelavo.cloud/dashboard?server=${encodeURIComponent(server.origin)}`
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className={itemClass}
                    >
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-panel-50 text-panel-600">
                        <Server className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-semibold text-ink">
                            {displayName}
                          </span>
                          {server.current && (
                            <span className="rounded-full bg-panel-50 px-2 py-0.5 text-[10px] font-medium text-panel-700">
                              Current
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 block break-words text-xs text-slate-500">
                          {[server.label ? server.serverIp : null, server.region || "Region unavailable"].filter(Boolean).join(" · ")}
                        </span>
                        <span className="mt-0.5 block text-xs text-slate-400">
                          {server.status === "active"
                            ? server.localUsername
                            : "Reconnect in Panelavo"}
                        </span>
                      </span>
                      <ExternalLink
                        aria-label={
                          server.status === "active"
                            ? "Opens manager in a new tab"
                            : "Reconnect server"
                        }
                        className="h-4 w-4 shrink-0 text-slate-400"
                      />
                    </a>
                  </DropdownMenu.Item>
                );
              })}
              {!filtered.length && (
                <p className="px-3 py-4 text-sm text-slate-500">
                  {query
                    ? "No servers match your search."
                    : "No connected servers yet."}
                </p>
              )}
            </>
          )}
          {data?.state === "choose_account" && (
            <>
              <p className="px-3 py-2 text-sm text-slate-500">
                Choose your Panelavo account.
              </p>
              {data.accounts?.map((choice) => (
                <DropdownMenu.Item
                  key={choice.id}
                  onSelect={(event) => {
                    event.preventDefault();
                    setAccount(choice.id);
                  }}
                  className={itemClass}
                >
                  {choice.username}
                </DropdownMenu.Item>
              ))}
            </>
          )}
          {data?.state === "sign_in" && (
            <div className="px-3 py-3">
              <p className="mb-3 text-sm leading-6 text-slate-500">
                {data.message ||
                  "Sign in with Panelavo to refresh your connected servers, then return here."}
              </p>
              {data.signInUrl && (
                <a
                  href={data.signInUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 text-sm font-semibold text-panel-700"
                >
                  Sign in with Panelavo <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          )}
          {data?.state === "link_required" && (
            <div className="px-3 py-3">
              <p className="mb-3 text-sm leading-6 text-slate-500">
                Link your Panelavo account in your profile to see its connected
                servers here.
              </p>
              <DropdownMenu.Item asChild>
                <a
                  href="/profile"
                  className="block rounded-lg py-1 text-sm font-semibold text-panel-700 outline-none data-[highlighted]:underline"
                >
                  Link Panelavo account
                </a>
              </DropdownMenu.Item>
            </div>
          )}
          <DropdownMenu.Separator className="my-2 h-px bg-slate-100" />
          <DropdownMenu.Item asChild>
            <a
              href="https://panelavo.cloud/dashboard"
              target="_blank"
              rel="noopener noreferrer"
              className={`${itemClass} justify-between text-slate-500`}
            >
              Manage account servers <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
