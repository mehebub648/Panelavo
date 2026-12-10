"use client";

import { useState } from "react";
import { Cloud, LoaderCircle, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { PanelavoSsoLink } from "@/server/auth/panelavo-sso-store";

export function PanelavoSsoManager({
  initialLinks,
}: {
  initialLinks: PanelavoSsoLink[];
}) {
  const [links, setLinks] = useState(initialLinks);
  const [busy, setBusy] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  async function link() {
    setBusy("link");
    try {
      const response = await fetch("/api/auth/panelavo/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword }),
      });
      const result = await response.json();
      if (!result.success)
        throw new Error(result.error?.message ?? "Panelavo linking could not start.");
      window.location.assign(result.data.authorizationUrl);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Panelavo linking could not start.");
      setBusy(null);
    }
  }
  async function revoke(id: string) {
    setBusy(id);
    try {
      const response = await fetch("/api/profile/panelavo-sso", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const result = await response.json();
      if (!result.success) throw new Error(result.error?.message ?? "Link could not be removed.");
      setLinks(result.data);
      toast.success("Panelavo login link removed");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Link could not be removed.");
    } finally {
      setBusy(null);
    }
  }
  return (
    <section className="overflow-hidden rounded-2xl border border-white/40 bg-white/60 shadow-card backdrop-blur-md">
      <div className="border-b border-slate-200/50 bg-slate-50/40 px-5 py-4 sm:px-6">
        <h3 className="flex items-center gap-2 font-bold">
          <Cloud className="h-4 w-4 text-panel-600" /> Login with Panelavo
        </h3>
        <p className="mt-0.5 text-sm text-slate-500">
          Link your Panelavo account to this local account for sign-in and the connected-server dropdown. Your local password is never shared.
        </p>
      </div>
      <div className="p-5 sm:p-6">
        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <div>
            <Label htmlFor="panelavo-link-password">Current local password</Label>
            <Input
              id="panelavo-link-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              className="mt-1.5"
            />
          </div>
          <Button disabled={busy !== null || !currentPassword} onClick={link}>
            {busy === "link" && <LoaderCircle className="h-4 w-4 animate-spin" />}
            Link Panelavo account
          </Button>
        </div>
      </div>
      {links.length > 0 && (
        <div className="divide-y divide-slate-100 border-t border-slate-100">
          {links.map((link) => (
            <div key={link.id} className="flex items-center justify-between gap-4 px-5 py-3 text-sm sm:px-6">
              <div>
                <p className="font-medium text-slate-700">{link.cloudUsername || "Panelavo account"}</p>
                <p className="text-xs text-slate-500">Connected account {link.connectionId}</p>
              </div>
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => revoke(link.id)}>
                {busy === link.id ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                Remove
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
