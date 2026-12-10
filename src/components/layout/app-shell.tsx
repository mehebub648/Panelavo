"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ChevronRight,
  LogOut,
  Menu,
  Plus,
  Search,
  UserRound,
  X,
} from "lucide-react";
import type { CloudPanelUser } from "@/types/cloudpanel";
import { Brand } from "@/components/brand";
import { ServerSwitchDropdown } from "./server-switch-dropdown";
import { CommandPalette } from "./command-palette";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  fleetSection,
  fleetSectionHref,
  selectedFleetServer,
} from "@/lib/fleet-navigation";
import {
  aboutItem,
  breadcrumbs,
  visibleNavigation,
  type NavItem,
} from "@/lib/navigation";
import { siteFromPath, type PaletteCommand } from "@/lib/command-palette";

export function AppShell({
  user,
  children,
}: {
  user: CloudPanelUser;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const superAdmin = user.panelRole === "super-admin";
  const serverId = superAdmin ? selectedFleetServer(pathname) : "local";
  const remote = serverId !== "local";
  const section = pathname.includes("/sites")
    ? "websites"
    : fleetSection(searchParams.get("tab"));
  const [servers, setServers] = useState<Array<{ id: string; label: string }>>(
    [],
  );
  useEffect(() => {
    if (!remote) return;
    const controller = new AbortController();
    void fetch("/api/connections", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((response) => response.json())
      .then((result) => {
        if (result.success) setServers(result.data.outgoing);
      })
      .catch(() => undefined);
    return () => controller.abort();
    // The connected-server list does not change between pages; load it once
    // on entering a remote server's pages, not on every navigation.
  }, [remote]);
  const [open, setOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mac, setMac] = useState(false);
  useEffect(() => {
    setMac(/Mac|iPhone|iPad/.test(navigator.userAgent));
    const toggle = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "k"
      )
        return;
      // Code editors use the shortcut for their own commands.
      if (
        event.defaultPrevented ||
        (event.target instanceof Element &&
          event.target.closest(".monaco-editor"))
      )
        return;
      event.preventDefault();
      setPaletteOpen((value) => !value);
    };
    window.addEventListener("keydown", toggle);
    return () => window.removeEventListener("keydown", toggle);
  }, []);
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);
  const trail = breadcrumbs(
    pathname,
    remote ? fleetSection(searchParams.get("tab")) : undefined,
  );
  const groups = visibleNavigation(user.panelRole);
  const hrefFor = (item: NavItem) =>
    remote ? fleetSectionHref(serverId, item.key) : item.href;
  const isActive = (item: NavItem) =>
    remote
      ? item.key === section
      : pathname === item.href || pathname.startsWith(`${item.href}/`);
  const navLink = (item: NavItem, compact = false) => {
    const active = isActive(item);
    const Icon = item.icon;
    return (
      <Link
        key={item.key}
        href={hrefFor(item)}
        aria-current={active ? "page" : undefined}
        onClick={() => setOpen(false)}
        className={cn(
          "flex items-center gap-3 rounded-lg px-3.5 font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500",
          compact ? "h-9 text-xs" : "h-10 text-sm",
          active
            ? "bg-panel-50 text-panel-700"
            : "text-slate-500 hover:bg-slate-50 hover:text-slate-900",
        )}
      >
        <Icon className={compact ? "h-4 w-4" : "h-[18px] w-[18px]"} />
        {item.label}
      </Link>
    );
  };
  async function logout() {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    } finally {
      router.replace("/login");
      router.refresh();
    }
  }
  const palettePages: PaletteCommand[] = [
    ...groups.flatMap((group) =>
      group.items.map((item) => ({
        label: item.label,
        href: item.href,
        icon: item.icon,
        group: group.label,
      })),
    ),
    { label: aboutItem.label, href: aboutItem.href, icon: aboutItem.icon },
    { label: "My profile", href: "/profile", icon: UserRound },
  ];
  const paletteActions: PaletteCommand[] = [
    ...(user.canCreateSites
      ? [{ label: "Add website", href: "/sites/new", icon: Plus }]
      : []),
    { label: "Sign out", run: () => void logout(), icon: LogOut },
  ];
  const sidebar = (
    <>
      <div className="flex h-20 items-center border-b border-slate-100 px-6">
        <Brand />
      </div>
      <nav
        className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 py-6"
        aria-label="Main navigation"
      >
        {groups.map((group) => (
          <div key={group.label ?? "main"} className="space-y-1">
            {group.label && (
              <p className="px-3.5 pb-1 pt-5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                {group.label}
              </p>
            )}
            {group.items.map((item) => navLink(item))}
          </div>
        ))}
      </nav>
      <div className="space-y-2 border-t border-slate-100 p-4">
        {navLink(aboutItem, true)}
        <ServerSwitchDropdown
          initialOpen={searchParams.get("switchServer") === "1"}
        />
      </div>
    </>
  );
  return (
    <div className="min-h-screen bg-page">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-slate-200/80 bg-white lg:flex">
        {sidebar}
      </aside>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button
            aria-label="Close navigation"
            className="absolute inset-0 bg-slate-950/30"
            onClick={() => setOpen(false)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Main menu"
            className="relative flex h-full w-[min(280px,85vw)] flex-col bg-white shadow-2xl"
          >
            {sidebar}
          </aside>
        </div>
      )}
      <div className="min-w-0 lg:pl-64">
        <header className="sticky top-0 z-20 flex min-h-20 flex-wrap items-center justify-between gap-y-2 border-b border-slate-200/80 bg-white/95 px-4 py-3 backdrop-blur sm:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden"
              aria-label="Open navigation"
              onClick={() => setOpen(true)}
            >
              {open ? <X /> : <Menu />}
            </Button>
            <nav aria-label="Breadcrumb" className="min-w-0">
              <ol className="flex min-w-0 items-center gap-1.5 text-sm">
                {trail.map((crumb, index) => {
                  const last = index === trail.length - 1;
                  return (
                    <li
                      key={`${index}:${crumb.label}`}
                      className={cn(
                        "min-w-0 items-center gap-1.5",
                        last ? "flex" : "hidden sm:flex",
                      )}
                    >
                      {index > 0 && (
                        <ChevronRight
                          aria-hidden
                          className="hidden h-3.5 w-3.5 shrink-0 text-slate-300 sm:block"
                        />
                      )}
                      {crumb.item ? (
                        <Link
                          href={hrefFor(crumb.item)}
                          className="truncate font-medium text-slate-500 hover:text-slate-900"
                        >
                          {crumb.label}
                        </Link>
                      ) : (
                        <span
                          aria-current={last ? "page" : undefined}
                          className={cn(
                            "truncate",
                            last ? "font-semibold text-ink" : "text-slate-400",
                          )}
                        >
                          {crumb.label}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ol>
              {remote && (
                <p className="mt-0.5 max-w-56 truncate text-xs font-medium text-panel-700">
                  {servers.find((server) => server.id === serverId)?.label ||
                    "Connected server"}
                </p>
              )}
            </nav>
          </div>
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Search pages and websites"
              aria-keyshortcuts="Control+K Meta+K"
              className="flex h-9 items-center gap-2 rounded-xl px-2.5 text-sm text-slate-400 transition hover:bg-slate-50 hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500 md:w-52 md:border md:border-slate-200 md:bg-white"
            >
              <Search className="h-4 w-4 shrink-0" />
              <span className="hidden flex-1 text-left md:inline">Search…</span>
              <kbd className="hidden rounded border border-slate-200 bg-slate-50 px-1.5 font-sans text-[11px] font-medium text-slate-500 md:inline">
                {mac ? "⌘K" : "Ctrl K"}
              </kbd>
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  aria-label="Open account menu"
                  className="flex items-center gap-3 rounded-xl px-2 py-1.5 text-left outline-none hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-panel-500"
                >
                  <span className="hidden text-right sm:block">
                    <span className="block text-sm font-semibold text-slate-800">
                      {user.username}
                    </span>
                    <span className="block text-xs capitalize text-slate-400">
                      {user.panelRole?.replace("-", " ") || "Server user"}
                    </span>
                  </span>
                  <span className="grid h-9 w-9 place-items-center rounded-full bg-panel-100 text-panel-700">
                    <UserRound className="h-4 w-4" />
                  </span>
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={8}
                  className="z-50 min-w-48 rounded-xl border border-slate-200 bg-white p-1.5 shadow-card"
                >
                  <DropdownMenu.Label className="px-2.5 py-2 text-xs text-slate-400">
                    Signed in as {user.username}
                    {remote ? " on this panel" : ""}
                  </DropdownMenu.Label>
                  <DropdownMenu.Separator className="my-1 h-px bg-slate-100" />
                  <DropdownMenu.Item
                    onSelect={() => router.push("/profile")}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-slate-700 outline-none hover:bg-slate-50"
                  >
                    <UserRound className="h-4 w-4" />
                    {remote ? "My profile on this panel" : "My profile"}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={logout}
                    disabled={loggingOut}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-red-600 outline-none hover:bg-red-50"
                  >
                    <LogOut className="h-4 w-4" />
                    {loggingOut ? "Signing out…" : "Sign out"}
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </header>
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          pages={palettePages}
          actions={paletteActions}
          currentDomain={remote ? undefined : siteFromPath(pathname)}
        />
        <main className="min-w-0 overflow-x-clip px-4 py-6 sm:px-8 sm:py-9">
          {children}
        </main>
      </div>
    </div>
  );
}
