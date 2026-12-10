"use client";

import { useState } from "react";
import {
  ArrowUpRight,
  Cloud,
  LoaderCircle,
  Power,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { PublicRegistrationState } from "@/server/registration/store";

export function InstallationRegistration({
  initialState,
  accountConnectUrl,
  apiBase = "",
}: {
  initialState: PublicRegistrationState;
  accountConnectUrl: string;
  apiBase?: string;
}) {
  const [state, setState] = useState(initialState);
  const [confirmErase, setConfirmErase] = useState(false);
  const [busy, setBusy] = useState<
    "disconnect" | "erase" | "retry-cleanup" | null
  >(null);

  async function update(body: object, action: typeof busy) {
    setBusy(action);
    try {
      const response = await fetch(`${apiBase}/api/registration`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!result.success)
        throw new Error(
          result.error?.message || "Registration could not be updated.",
        );
      setState(result.data);
      if (result.data.pendingCleanup) {
        toast.warning(
          "Local reporting is off. Cloud cleanup still needs a retry.",
        );
      } else
        toast.success(
          action === "erase" ||
            (action === "retry-cleanup" && state.pendingCleanup === "erase")
            ? "Legacy version history erased"
            : "Installation disconnected",
        );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Registration could not be updated.",
      );
    } finally {
      setBusy(null);
    }
  }

  const status = {
    off: "Not registered",
    registering: "Registration pending",
    connected: "Registered",
    "needs-code": "New registration code needed",
    "cleanup-pending": "Cloud cleanup pending",
  }[state.status];

  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card">
      <div className="flex items-start gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-panel-50 text-panel-600">
          <Cloud className="h-5 w-5" />
        </span>
        <div>
          <h3 className="font-bold">Panelavo Cloud account</h3>
          <p className="text-sm text-slate-500">
            Connect your account to see and manage this server in Panelavo
            Cloud.
          </p>
        </div>
      </div>
      <div className="space-y-5 p-5 sm:p-6">
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950">
          <p className="font-semibold">
            Your server login stays on this server.
          </p>
          <p className="mt-1">
            Connecting uses Panelavo&apos;s secure approval screen. Panelavo
            Cloud never receives your CloudPanel password or SSH credentials,
            and every request keeps this account&apos;s current website
            permissions.
          </p>
        </div>
        <Button asChild>
          <a href={accountConnectUrl} target="_blank" rel="noreferrer">
            <Cloud className="h-4 w-4" />
            Connect your Panelavo account
            <ArrowUpRight className="h-4 w-4" />
          </a>
        </Button>
        <p className="text-xs leading-5 text-slate-500">
          Optional version history is separate from account access. When
          enabled, its report contains only a random installation ID, public
          server IP and Panelavo version. The controls below affect only this
          legacy reporting history; account connections are managed in
          Panelavo Cloud.
        </p>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3">
          <div>
            <p className="text-sm font-semibold">
              Optional version history: {status}
            </p>
            {state.installationId && (
              <p className="mt-0.5 font-mono text-xs text-slate-500">
                ID {state.installationId}
              </p>
            )}
          </div>
          {state.lastSuccessfulReportAt && (
            <p className="text-xs text-slate-500">
              Last reported {new Date(state.lastSuccessfulReportAt).toLocaleString()}
            </p>
          )}
        </div>
        {state.error && (
          <p
            role="alert"
            className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900"
          >
            {state.error}
          </p>
        )}
        {state.enabled && (
          <div className="flex flex-wrap gap-3 border-t border-slate-100 pt-4">
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() => void update({ action: "disconnect" }, "disconnect")}
            >
              {busy === "disconnect" ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <Power className="h-4 w-4" />
              )}
              Disconnect
            </Button>
            <Button
              variant="outline"
              disabled={busy !== null}
              className="text-red-700 hover:bg-red-50 hover:text-red-800"
              onClick={() => setConfirmErase(true)}
            >
              {busy === "erase" ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="h-4 w-4" />
              )}
              Erase legacy history
            </Button>
          </div>
        )}
        {state.pendingCleanup && (
          <Button
            disabled={busy !== null}
            onClick={() => void update({ action: "retry-cleanup" }, "retry-cleanup")}
          >
            {busy === "retry-cleanup" ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            Retry cloud{" "}
            {state.pendingCleanup === "erase" ? "erasure" : "disconnect"}
          </Button>
        )}
      </div>
      {confirmErase && (
        <ConfirmDialog
          title="Erase legacy history?"
          message="This erases the legacy registration and version reports. Account connections are managed separately in Panelavo Cloud."
          confirmText="Erase"
          onCancel={() => setConfirmErase(false)}
          onConfirm={() => {
            setConfirmErase(false);
            void update({ action: "erase" }, "erase");
          }}
        />
      )}
    </section>
  );
}
