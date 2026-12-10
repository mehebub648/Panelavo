"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  Clock,
  LoaderCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import {
  cronScheduleError,
  describeSchedule,
  hasUnescapedPercent,
} from "@/lib/cron";
import { formatRelative } from "@/lib/format";
import { stripAnsi } from "@/lib/log-buffer";
import { cn } from "@/lib/utils";

export type CronJob = {
  id: string;
  /** The five schedule fields. */
  schedule?: string;
  /** The crontab line CloudPanel writes for the job. */
  expression?: string;
  /** The command, without the mark that pauses it. */
  command: string;
  paused?: boolean;
};

export type CronData = { sitePath?: string; items?: CronJob[] };

type CronRun = {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs?: number;
};

type Draft = {
  id?: string;
  paused?: boolean;
  schedule: string;
  command: string;
};

const QUICK_SCHEDULES = [
  ["Every 5 minutes", "*/5 * * * *"],
  ["Hourly", "0 * * * *"],
  ["Daily at midnight", "0 0 * * *"],
  ["Weekly", "0 0 * * 0"],
] as const;

function scheduleOf(job: CronJob) {
  return (
    job.schedule ??
    (job.expression ?? "").trim().split(/\s+/).slice(0, 5).join(" ")
  );
}

function failure(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function duration(milliseconds: number) {
  if (milliseconds < 1000) return `${milliseconds} ms`;
  const seconds = Math.round(milliseconds / 1000);
  return seconds < 60
    ? `${seconds} s`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/**
 * The website's cron jobs. Jobs can be added, edited, paused, resumed, run
 * once now and deleted; the last start of each job comes from the system
 * journal, read after the list shows.
 */
export function CronManager({
  domain,
  initialData,
  apiBase = "",
  canWrite = true,
}: {
  domain: string;
  initialData: CronData;
  apiBase?: string;
  canWrite?: boolean;
}) {
  const endpoint = `${apiBase}/api/sites/${encodeURIComponent(domain)}/sections/cron-jobs`;
  const sitePath = initialData.sitePath ?? "site";
  const [jobs, setJobs] = useState(() => initialData.items ?? []);
  const [refreshing, setRefreshing] = useState(false);
  const [starts, setStarts] = useState<Record<string, number> | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftError, setDraftError] = useState("");
  const [saving, setSaving] = useState(false);
  const [runTarget, setRunTarget] = useState<CronJob | null>(null);
  const [run, setRun] = useState<{ job: CronJob; result: CronRun } | null>(
    null,
  );
  const [deleteTarget, setDeleteTarget] = useState<CronJob | null>(null);
  const hasJobs = jobs.length > 0;

  // Reading the journal takes about a second, so it follows the list.
  useEffect(() => {
    if (!canWrite || !hasJobs) return;
    let current = true;
    apiFetch<{ runs?: { id: string; startedAt: number }[] }>(endpoint, {
      body: { action: "history" },
      errorMessage: "Could not read when the jobs last started.",
    })
      .then((data) => {
        if (!current) return;
        setStarts(
          Object.fromEntries(
            (data.runs ?? []).map((entry) => [entry.id, entry.startedAt]),
          ),
        );
        setHistoryFailed(false);
      })
      .catch(() => {
        if (current) setHistoryFailed(true);
      });
    return () => {
      current = false;
    };
  }, [canWrite, endpoint, hasJobs, historyVersion]);

  async function refresh(withHistory = false) {
    setRefreshing(true);
    try {
      const data = await apiFetch<CronData>(endpoint, {
        cache: "no-store",
        errorMessage: "Could not list the cron jobs.",
      });
      setJobs(data.items ?? []);
      if (withHistory) setHistoryVersion((version) => version + 1);
    } catch (error) {
      toast.error(failure(error, "Could not list the cron jobs."));
    } finally {
      setRefreshing(false);
    }
  }

  async function act(
    key: string,
    body: Record<string, unknown>,
    success: string,
    errorMessage: string,
  ) {
    setBusy(key);
    try {
      await apiFetch(endpoint, { body, errorMessage });
      toast.success(success);
      await refresh();
      return true;
    } catch (error) {
      toast.error(failure(error, errorMessage));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function runNow(job: CronJob) {
    setBusy(`run:${job.id}`);
    try {
      const data = await apiFetch<{ run: CronRun }>(endpoint, {
        body: { action: "run", id: job.id },
        errorMessage: "Could not run the cron job.",
      });
      setRun({ job, result: data.run });
      setRunTarget(null);
    } catch (error) {
      toast.error(failure(error, "Could not run the cron job."));
    } finally {
      setBusy(null);
    }
  }

  function openDraft(job?: CronJob) {
    setDraftError("");
    setDraft(
      job
        ? {
            id: job.id,
            paused: job.paused,
            schedule: scheduleOf(job),
            command: job.command,
          }
        : { schedule: "*/5 * * * *", command: "" },
    );
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const problem =
      cronScheduleError(draft.schedule) ??
      (draft.command.trim() ? null : "Enter the command to run.");
    if (problem) {
      setDraftError(problem);
      return;
    }
    setSaving(true);
    setDraftError("");
    try {
      await apiFetch(endpoint, {
        body: {
          action: draft.id ? "edit" : "add",
          ...(draft.id ? { id: draft.id } : {}),
          schedule: draft.schedule.trim(),
          command: draft.command,
        },
        errorMessage: "Could not save the cron job.",
      });
      toast.success(draft.id ? "Cron job saved" : "Cron job added");
      setDraft(null);
      await refresh();
    } catch (error) {
      setDraftError(failure(error, "Could not save the cron job."));
    } finally {
      setSaving(false);
    }
  }

  function lastStart(job: CronJob) {
    if (historyFailed)
      return "Last start unknown: the system journal could not be read.";
    if (starts === null) return "Checking when it last started…";
    const started = starts[job.id];
    return started
      ? `Last started ${formatRelative(started * 1000)}`
      : "Not started by cron in the past 8 days";
  }

  return (
    <>
      <Card>
        <CardHeader
          icon={Clock}
          title="Scheduled jobs"
          description="Jobs run as the site user from its home folder. Times use the server's time zone."
          actions={
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={refreshing}
                onClick={() => void refresh(true)}
              >
                <RefreshCw
                  className={cn("h-4 w-4", refreshing && "animate-spin")}
                />
                Refresh
              </Button>
              {canWrite && (
                <Button size="sm" onClick={() => openDraft()}>
                  <Plus className="h-4 w-4" /> Add cron job
                </Button>
              )}
            </>
          }
        />
        {hasJobs ? (
          <ul className="divide-y divide-slate-100">
            {jobs.map((job) => {
              const schedule = scheduleOf(job);
              const started = starts?.[job.id];
              const jobBusy = busy?.endsWith(`:${job.id}`) ?? false;
              return (
                <li
                  key={job.id}
                  className="flex flex-col gap-3 px-5 py-4 sm:px-6 lg:flex-row lg:items-start lg:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">
                        {describeSchedule(schedule) ?? "Custom schedule"}
                      </span>
                      <code className="rounded bg-panel-50 px-1.5 py-0.5 text-xs text-panel-700">
                        {schedule}
                      </code>
                      {job.paused && <Badge tone="warning">Paused</Badge>}
                    </div>
                    <code className="mt-2 block whitespace-pre-wrap break-all font-mono text-sm text-slate-700">
                      {job.command}
                    </code>
                    <p
                      className="mt-1.5 text-xs text-slate-500"
                      title={
                        started
                          ? new Date(started * 1000).toLocaleString()
                          : undefined
                      }
                    >
                      {lastStart(job)}
                    </p>
                  </div>
                  {canWrite && (
                    <div className="-ml-2 flex shrink-0 flex-wrap items-center gap-1 lg:ml-0">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={jobBusy}
                        onClick={() => setRunTarget(job)}
                      >
                        <Zap className="h-4 w-4" /> Run now
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={jobBusy}
                        onClick={() => openDraft(job)}
                      >
                        <Pencil className="h-4 w-4" /> Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={jobBusy}
                        onClick={() =>
                          void act(
                            `pause:${job.id}`,
                            {
                              action: job.paused ? "resume" : "pause",
                              id: job.id,
                            },
                            job.paused ? "Cron job resumed" : "Cron job paused",
                            job.paused
                              ? "Could not resume the cron job."
                              : "Could not pause the cron job.",
                          )
                        }
                      >
                        {busy === `pause:${job.id}` ? (
                          <LoaderCircle className="h-4 w-4 animate-spin" />
                        ) : job.paused ? (
                          <Play className="h-4 w-4" />
                        ) : (
                          <Pause className="h-4 w-4" />
                        )}
                        {job.paused ? "Resume" : "Pause"}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-red-600 hover:bg-red-50 hover:text-red-700"
                        disabled={jobBusy}
                        onClick={() => setDeleteTarget(job)}
                      >
                        <Trash2 className="h-4 w-4" /> Delete
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="p-5 sm:p-6">
            <EmptyState
              icon={Clock}
              title="No cron jobs yet"
              description="Run a command on a schedule, such as a framework scheduler or a nightly cleanup."
              action={
                canWrite ? (
                  <Button size="sm" onClick={() => openDraft()}>
                    <Plus className="h-4 w-4" /> Add cron job
                  </Button>
                ) : undefined
              }
            />
          </div>
        )}
      </Card>

      {draft && (
        <Dialog
          title={draft.id ? "Edit cron job" : "Add cron job"}
          description={
            draft.paused
              ? "This job is paused and stays paused after you save."
              : undefined
          }
          size="lg"
          busy={saving}
          onClose={() => setDraft(null)}
          footer={
            <>
              <Button
                variant="outline"
                disabled={saving}
                onClick={() => setDraft(null)}
              >
                Cancel
              </Button>
              <Button type="submit" form="cron-job-form" disabled={saving}>
                {saving && <LoaderCircle className="h-4 w-4 animate-spin" />}
                {draft.id ? "Save changes" : "Add job"}
              </Button>
            </>
          }
        >
          <form
            id="cron-job-form"
            className="space-y-5"
            noValidate
            onSubmit={(event) => void save(event)}
          >
            <div>
              <Label htmlFor="cron-schedule">Schedule</Label>
              <Input
                id="cron-schedule"
                value={draft.schedule}
                placeholder="*/5 * * * *"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                onChange={(event) =>
                  setDraft({ ...draft, schedule: event.target.value })
                }
              />
              <p className="mt-1.5 text-xs text-slate-500">
                {describeSchedule(draft.schedule) ??
                  "Minute, hour, day of month, month and day of week."}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {QUICK_SCHEDULES.map(([label, value]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={draft.schedule.trim() === value}
                    className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium hover:bg-panel-50 aria-pressed:border-panel-500 aria-pressed:bg-panel-50 aria-pressed:text-panel-700"
                    onClick={() => setDraft({ ...draft, schedule: value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <Label htmlFor="cron-command">Command</Label>
              <textarea
                id="cron-command"
                value={draft.command}
                rows={4}
                spellCheck={false}
                placeholder="php artisan schedule:run"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm outline-none ring-panel-500 focus:ring-2"
                onChange={(event) =>
                  setDraft({ ...draft, command: event.target.value })
                }
              />
              <p className="mt-1 text-xs text-slate-500">
                One command per line. Lines run in order and stop at the first
                that fails.
              </p>
              {hasUnescapedPercent(draft.command) && (
                <p className="mt-1 text-xs text-amber-700">
                  Cron reads % as the start of the command&apos;s input. Write
                  \% for a literal percent sign, as in date +\%F.
                </p>
              )}
            </div>
            {!draft.id && (
              <div className="grid gap-2">
                <span className="text-xs font-medium text-slate-500">
                  Command templates
                </span>
                {[
                  [
                    "Laravel scheduler",
                    `cd ${sitePath} && php artisan schedule:run`,
                  ],
                  [
                    "WordPress cron",
                    `cd ${sitePath} && wp cron event run --due-now`,
                  ],
                  ["Node.js task", `cd ${sitePath} && npm run cron`],
                ].map(([label, command]) => (
                  <button
                    key={label}
                    type="button"
                    className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-left text-sm hover:bg-panel-50"
                    onClick={() => setDraft({ ...draft, command })}
                  >
                    <b className="block text-xs text-slate-700">{label}</b>
                    <code className="mt-1 block truncate text-xs text-slate-500">
                      {command}
                    </code>
                  </button>
                ))}
              </div>
            )}
            {draftError && (
              <p role="alert" className="text-sm font-medium text-red-600">
                {draftError}
              </p>
            )}
          </form>
        </Dialog>
      )}

      {runTarget && (
        <ConfirmDialog
          title="Run this job now?"
          variant="default"
          message={
            <>
              <code className="mb-2 block break-all rounded bg-slate-50 p-2 text-xs text-slate-700">
                {runTarget.command}
              </code>
              It runs once as the site user, the way cron would, and Panelavo
              waits up to five minutes for it to finish.
            </>
          }
          confirmText={busy === `run:${runTarget.id}` ? "Running…" : "Run now"}
          busy={busy === `run:${runTarget.id}`}
          onConfirm={() => void runNow(runTarget)}
          onCancel={() => setRunTarget(null)}
        />
      )}

      {run && (
        <Dialog
          title={
            run.result.timedOut ? "The job was stopped" : "The job finished"
          }
          description={
            <code className="break-all text-xs">{run.job.command}</code>
          }
          size="lg"
          onClose={() => setRun(null)}
          footer={
            <Button variant="outline" onClick={() => setRun(null)}>
              Close
            </Button>
          }
        >
          <div className="mb-4 flex flex-wrap gap-2">
            <Badge
              tone={
                run.result.exitCode === 0 && !run.result.timedOut
                  ? "success"
                  : "danger"
              }
            >
              {run.result.timedOut
                ? "Stopped after 5 minutes"
                : `Exit code ${run.result.exitCode}`}
            </Badge>
            {run.result.durationMs !== undefined && (
              <Badge>Took {duration(run.result.durationMs)}</Badge>
            )}
          </div>
          {[
            ["Output", run.result.stdout],
            ["Errors", run.result.stderr],
          ]
            .filter(([, text]) => text)
            .map(([label, text]) => (
              <div key={label} className="mb-4 last:mb-0">
                <h3 className="mb-1.5 text-sm font-semibold text-slate-700">
                  {label}
                </h3>
                <pre
                  aria-label={label}
                  className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-950 p-4 font-mono text-xs text-slate-100"
                >
                  {stripAnsi(text)}
                </pre>
              </div>
            ))}
          {!run.result.stdout && !run.result.stderr && (
            <p className="text-sm text-slate-500">
              The command printed nothing.
            </p>
          )}
        </Dialog>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title="Delete this cron job?"
          message={
            <>
              <code className="mb-2 block break-all rounded bg-slate-50 p-2 text-xs text-slate-700">
                {deleteTarget.command}
              </code>
              It stops running and is removed from the site&apos;s crontab.
            </>
          }
          confirmText="Delete job"
          busy={busy === `delete:${deleteTarget.id}`}
          onConfirm={() =>
            void act(
              `delete:${deleteTarget.id}`,
              { action: "delete", id: deleteTarget.id },
              "Cron job deleted",
              "Could not delete the cron job.",
            ).then((done) => {
              if (done) setDeleteTarget(null);
            })
          }
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </>
  );
}
