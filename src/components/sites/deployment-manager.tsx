"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle, Rocket } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { DeployHookManager } from "@/components/sites/deploy-hook-manager";
import type { McpJob } from "@/server/jobs/background-jobs";
import type { DeploymentJobSummary } from "@/server/deploy/deployments";
import type { DeploymentResult } from "@/lib/deployment";
import { usePolling } from "@/lib/use-polling";

type DeploymentJobView = DeploymentJobSummary &
  Partial<Pick<McpJob, "result" | "progress" | "logs">>;

export function DeploymentOutput({ result }: { result: DeploymentResult }) {
  return (
    <div className="space-y-2">
      {result.source && (
        <p className="break-all text-xs text-slate-500">
          {result.source.status === "updated"
            ? "Source updated"
            : "Current files"}
          {result.source.commit ? ` · ${result.source.commit}` : ""}
          {result.source.localChanges ? " · includes local changes" : ""}
        </p>
      )}
      {result.recovery && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-950">
          <p className="font-semibold">
            Recovery backup: {result.recovery.backupId}
          </p>
          <p className="mt-1">
            Application files and existing databases were saved before the
            in-place deployment. The required health check used{" "}
            <code>{result.recovery.healthPath}</code>.
          </p>
          <p className="mt-1">
            The snapshot is retained for manual restore from Backups.{" "}
            {result.recovery.limitations}
          </p>
        </div>
      )}
      {result.deployment?.steps.map((step, index) => (
        <details
          key={`${index}:${step.command}`}
          open={step.exitCode !== 0}
          className="rounded-lg border p-3"
        >
          <summary className="cursor-pointer text-sm font-medium">
            {step.exitCode === 0 ? "Completed" : "Failed"}: {step.label}
          </summary>
          {step.applicationHealth && (
            <p className="mt-2 text-sm">
              Application HTTP health:{" "}
              {step.applicationHealth === "not_checked"
                ? "not checked"
                : step.applicationHealth}
              . Listener verification: {step.portVerification}.
              {step.applicationHealth === "healthy" &&
              step.portVerification === "failed"
                ? " The application responds, but deployment verification needs attention."
                : ""}
            </p>
          )}
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-3 text-xs text-slate-100">
            {step.output || "No output."}
          </pre>
        </details>
      ))}
    </div>
  );
}

export function DeploymentManager({
  domain,
  apiBase = "",
  canWrite,
  branch,
  source = "latest",
  blockedReason,
  onFinished,
  compact = false,
}: {
  domain: string;
  apiBase?: string;
  canWrite: boolean;
  branch?: string;
  source?: "latest" | "current";
  blockedReason?: string;
  onFinished?: () => void;
  compact?: boolean;
}) {
  const base = `${apiBase}/api/sites/${encodeURIComponent(domain)}`;
  const pendingKey = useRef<string | undefined>(undefined);
  // Summaries for every deployment; only the shown job carries its output.
  const [jobs, setJobs] = useState<DeploymentJobView[]>([]);
  const [loading, setLoading] = useState(true);
  const [historyUnavailable, setHistoryUnavailable] = useState(true);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submissionUnknown, setSubmissionUnknown] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selected, setSelected] = useState<string>();
  // Read by refresh without making it re-run on every selection change: a new
  // deployment arrives complete from its POST, and history picks fetch
  // their own details.
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selected;
  const active = jobs.find((job) =>
    ["queued", "running", "cancelling", "unknown"].includes(job.status),
  );
  const outcomeUnknown = active?.status === "unknown";
  const latest = jobs.find((job) => job.id === selected) ?? jobs[0];
  const lastSuccess = jobs.find((job) => job.status === "succeeded");
  const successfulCommit =
    lastSuccess?.commit ??
    (lastSuccess?.result as DeploymentResult | undefined)?.source?.commit;
  const refresh = useCallback(async () => {
    try {
      const shownId = selectedRef.current;
      const detail = shownId ? `&detail=${encodeURIComponent(shownId)}` : "";
      const response = await fetch(`${base}/deployments?view=summary${detail}`, {
        cache: "no-store",
      });
      const result = await response.json();
      if (!result.success)
        throw new Error(
          result.error?.message || "Deployment history could not be loaded.",
        );
      setHistoryUnavailable(false);
      const shown: McpJob | undefined = result.data.detail;
      setJobs(
        (result.data.jobs ?? []).map((job: DeploymentJobView) =>
          job.id === shown?.id ? shown : job,
        ),
      );
      setError("");
    } catch (reason) {
      setHistoryUnavailable(true);
      setError(
        reason instanceof Error
          ? reason.message
          : "Deployment history could not be loaded.",
      );
    } finally {
      setLoading(false);
    }
  }, [base]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  function showJob(id: string) {
    selectedRef.current = id;
    setSelected(id);
    void refresh();
  }
  // Each poll re-checks live site access through the privileged broker, so
  // slow down during long deployments and pause in hidden tabs.
  usePolling(refresh, Boolean(active) || submissionUnknown, {
    intervalMs: 2000,
    maxIntervalMs: 8000,
    backoff: 1.5,
  });
  useEffect(() => {
    if (latest?.finishedAt) onFinished?.();
  }, [latest?.finishedAt, onFinished]);
  async function deploy() {
    setConfirm(false);
    setSubmitting(true);
    setError("");
    try {
      let response: Response;
      try {
        response = await fetch(`${base}/deployments`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": (pendingKey.current ??= crypto.randomUUID()),
          },
          body: JSON.stringify({
            source,
            ...(source === "latest" && branch ? { branch } : {}),
          }),
        });
      } catch {
        setSubmissionUnknown(true);
        return;
      }
      let result: {
        success?: boolean;
        data?: McpJob;
        error?: { message?: string };
      };
      try {
        result = await response.json();
      } catch {
        setSubmissionUnknown(true);
        return;
      }
      if (!result.success) {
        if (response.status >= 400 && response.status < 500)
          pendingKey.current = undefined;
        throw new Error(result.error?.message || "Deployment could not start.");
      }
      if (!result.data) {
        setSubmissionUnknown(true);
        return;
      }
      pendingKey.current = undefined;
      setSubmissionUnknown(false);
      const job = result.data;
      setSelected(job.id);
      setJobs((items) => [
        job,
        ...items.filter((item) => item.id !== job.id),
      ]);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Deployment could not start.",
      );
    } finally {
      setSubmitting(false);
    }
  }
  return (
    <section
      className="min-w-0 space-y-4 rounded-2xl border bg-white p-5 shadow-card"
      aria-label="Deployment"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-bold">Deployment</h3>
          <p className="mt-1 text-xs text-slate-500">
            {lastSuccess?.finishedAt
              ? `Last successful deployment: ${new Date(lastSuccess.finishedAt).toLocaleString()}${successfulCommit ? ` · ${successfulCommit.slice(0, 12)}` : ""}`
              : loading
                ? "Loading deployment history…"
                : "No successful deployment in recent history."}
          </p>
        </div>
        {canWrite && (
          <Button
            onClick={() => setConfirm(true)}
            disabled={
              loading ||
              historyUnavailable ||
              submitting ||
              submissionUnknown ||
              Boolean(active) ||
              Boolean(blockedReason)
            }
          >
            {active || submitting || submissionUnknown ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <Rocket className="h-4 w-4" />
            )}
            {submissionUnknown
              ? "Deployment status unknown"
              : outcomeUnknown
                ? "Deployment outcome unknown"
                : active
                  ? "Deployment running"
                  : source === "latest"
                    ? "Deploy latest changes"
                    : "Deploy current files"}
          </Button>
        )}
      </div>
      {blockedReason && canWrite && (
        <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
          {blockedReason}
        </p>
      )}
      {submissionUnknown && (
        <div
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <p className="font-semibold">Deployment submission is unresolved</p>
          <p className="mt-1">
            The connection ended before Panelavo confirmed the deployment job.
            The same submission may already be running, so a new deployment is
            blocked while this page keeps checking server history. Inspect the
            website or SSH before reloading or attempting manual recovery.
          </p>
        </div>
      )}
      {outcomeUnknown && (
        <div
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <p className="font-semibold">
            Deployment outcome could not be confirmed
          </p>
          <p className="mt-1">
            Panelavo will keep checking, and new deployments remain blocked.
            Inspect the website and server state before manual recovery or any
            retry.
          </p>
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-lg bg-red-50 p-3 text-sm text-red-800"
        >
          {error}{" "}
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      )}
      {latest && (
        <div className="space-y-3" aria-live="polite">
          <p className="text-sm font-semibold">
            {latest.kind}: {latest.status.replaceAll("-", " ")}
          </p>
          {latest.error && (
            <p className="text-sm text-red-700">{latest.error}</p>
          )}
          {canWrite && (
            <>
              {latest.result == null &&
                latest.progress?.map((event, index) => (
                  <div key={index} className="text-sm">
                    <span>
                      {event.label}: {event.status}
                    </span>
                    {event.commit && (
                      <code className="ml-2 break-all text-xs">
                        {event.commit}
                      </code>
                    )}
                    {event.backupId && (
                      <code className="ml-2 break-all text-xs">
                        {event.backupId}
                      </code>
                    )}
                    {event.status === "failed" && event.output && (
                      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-3 text-xs text-slate-100">
                        {event.output}
                      </pre>
                    )}
                  </div>
                ))}
              {latest.result != null && (
                <DeploymentOutput result={latest.result as DeploymentResult} />
              )}
            </>
          )}
        </div>
      )}
      {jobs.length > 1 && (
        <details>
          <summary className="cursor-pointer text-sm font-medium">
            Deployment history
          </summary>
          <div className="mt-2 space-y-1">
            {jobs.map((job) => (
              <button
                key={job.id}
                onClick={() => showJob(job.id)}
                className="block w-full rounded p-2 text-left text-xs hover:bg-slate-50"
              >
                {new Date(job.createdAt).toLocaleString()} · {job.kind} ·{" "}
                {job.status}
              </button>
            ))}
          </div>
        </details>
      )}
      {canWrite && !compact && (
        <details
          onToggle={(event) => setSettingsOpen(event.currentTarget.open)}
        >
          <summary className="cursor-pointer text-sm font-medium">
            Deployment settings & automatic deployment
          </summary>
          {settingsOpen && (
            <div className="mt-4">
              <DeployHookManager domain={domain} apiBase={apiBase} />
            </div>
          )}
        </details>
      )}
      {confirm && (
        <ConfirmDialog
          title={
            source === "latest"
              ? "Deploy latest changes?"
              : "Deploy current files?"
          }
          message={
            <div className="space-y-2">
              <p>
                {source === "latest"
                  ? "Update to the configured branch and run the deployment steps in the current application directory."
                  : "Run deployment steps on the current application files, including local changes."}{" "}
                Traffic may be briefly interrupted.
              </p>
              <p>
                Before files or runtime change, Panelavo must create a recovery
                backup of the application files and every existing database. If
                that backup fails, deployment stops.
              </p>
              <p>
                The deployment must pass its configured health check. A failed
                deployment keeps the snapshot for manual restore from Backups;
                restore overlays files and imports databases, so it is not an
                automatic or exact point-in-time rollback.
              </p>
            </div>
          }
          confirmText="Deploy"
          variant="default"
          onCancel={() => setConfirm(false)}
          onConfirm={() => void deploy()}
        />
      )}
    </section>
  );
}
