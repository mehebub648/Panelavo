"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpToLine,
  Download,
  FileText,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { formatBytes, formatRelative } from "@/lib/format";
import {
  LOG_READ_LIMIT,
  appendChunk,
  chunkFromRead,
  matchingLines,
  prependChunk,
  stripAnsi,
  viewFromChunk,
  type LogRead,
  type LogView,
} from "@/lib/log-buffer";
import { usePolling } from "@/lib/use-polling";
import { cn } from "@/lib/utils";

export type LogFile = {
  name: string;
  size?: number;
  /** Unix seconds. */
  modified?: number;
  readable?: boolean;
};

export type LogsData = {
  path?: string;
  items?: string[];
  files?: LogFile[];
  error?: string;
};

const PM2_PREFIX = ".pm2/";
/** Names that CloudPanel's logrotate and pm2-logrotate give older copies. */
const ROTATED = /\d{4}-\d{2}-\d{2}|\.gz$|\.backup$/;
// Following reads the log as the site user through the broker. Poll every
// 3 seconds while entries arrive and slow down to 15 seconds while it is quiet.
const FOLLOW_INTERVAL_MS = 3000;
const FOLLOW_IDLE_MS = 15_000;

function filesOf(data: LogsData): LogFile[] {
  return data.files ?? (data.items ?? []).map((name) => ({ name }));
}

function label(name: string) {
  return name.startsWith(PM2_PREFIX) ? name.slice(PM2_PREFIX.length) : name;
}

function details(size?: number, modified?: number) {
  return [
    size === undefined ? null : formatBytes(size, "Empty"),
    modified ? `updated ${formatRelative(modified * 1000)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function failure(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * The website's logs: files in ~/logs and its PM2 logs. The viewer loads the
 * newest part, pages back on request, searches what is loaded, and can follow
 * new entries. Reads and clearing run as the site user in the bridge.
 */
export function LogsManager({
  domain,
  initialData,
  canWrite = true,
}: {
  domain: string;
  initialData: LogsData;
  canWrite?: boolean;
}) {
  const endpoint = `/api/sites/${encodeURIComponent(domain)}/sections/logs`;
  const [files, setFiles] = useState(() => filesOf(initialData));
  const [listError, setListError] = useState(initialData.error ?? "");
  const [refreshing, setRefreshing] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [view, setView] = useState<LogView | null>(null);
  const [viewError, setViewError] = useState("");
  const [following, setFollowing] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [query, setQuery] = useState("");
  const [clearTarget, setClearTarget] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const output = useRef<HTMLPreElement>(null);
  const atBottom = useRef(true);
  const keepFromBottom = useRef<number | null>(null);

  const read = async (body: Record<string, unknown>) =>
    chunkFromRead(
      await apiFetch<LogRead>(endpoint, {
        body: { action: "read", ...body },
        errorMessage: "Could not read this log.",
      }),
    );

  async function refresh() {
    setRefreshing(true);
    try {
      const data = await apiFetch<LogsData>(endpoint, {
        cache: "no-store",
        errorMessage: "Could not list the logs.",
      });
      setFiles(filesOf(data));
      setListError(data.error ?? "");
    } catch (error) {
      setListError(failure(error, "Could not list the logs."));
    } finally {
      setRefreshing(false);
    }
  }

  async function open(name: string) {
    setOpening(name);
    try {
      const chunk = await read({ name, limit: LOG_READ_LIMIT });
      atBottom.current = true;
      setQuery("");
      setViewError("");
      setFollowing(false);
      setView(viewFromChunk(chunk));
    } catch (error) {
      toast.error(failure(error, "Could not read this log."));
    } finally {
      setOpening(null);
    }
  }

  async function loadOlder() {
    if (!view || view.start === 0) return;
    const offset = Math.max(0, view.start - LOG_READ_LIMIT);
    setLoadingOlder(true);
    try {
      const chunk = await read({
        name: view.name,
        offset,
        limit: view.start - offset,
        inode: view.inode,
      });
      const element = output.current;
      keepFromBottom.current = element
        ? element.scrollHeight - element.scrollTop
        : null;
      setView((current) =>
        current?.name === chunk.name ? prependChunk(current, chunk) : current,
      );
      setViewError("");
    } catch (error) {
      setViewError(failure(error, "Could not read this log."));
    } finally {
      setLoadingOlder(false);
    }
  }

  usePolling(
    async () => {
      if (!view) return;
      try {
        const chunk = await read({
          name: view.name,
          offset: view.end,
          follow: true,
          inode: view.inode,
        });
        setView((current) =>
          current?.name === chunk.name ? appendChunk(current, chunk) : current,
        );
        setViewError("");
        return chunk.end !== view.end;
      } catch (error) {
        setFollowing(false);
        setViewError(failure(error, "Could not read this log."));
      }
    },
    following && view !== null,
    {
      intervalMs: FOLLOW_INTERVAL_MS,
      maxIntervalMs: FOLLOW_IDLE_MS,
      backoff: 1.5,
    },
  );

  async function clear(name: string) {
    setClearing(true);
    try {
      await apiFetch(endpoint, {
        body: { action: "clear", name },
        errorMessage: "Could not clear this log.",
      });
      toast.success(`Cleared ${label(name)}.`);
      await refresh();
    } catch (error) {
      toast.error(failure(error, "Could not clear this log."));
    } finally {
      setClearing(false);
      setClearTarget(null);
    }
  }

  function download() {
    if (!view) return;
    const url = URL.createObjectURL(
      new Blob([view.text], { type: "text/plain;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `${domain}-${label(view.name).replaceAll("/", "-")}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const shown = useMemo(() => {
    if (!view) return null;
    const clean = stripAnsi(view.text);
    const needle = query.trim();
    return needle
      ? matchingLines(clean, needle)
      : { text: clean, count: null as number | null };
  }, [view, query]);

  // Newest entries sit at the bottom: stay there while the reader is there,
  // and keep the reader's place when older entries are added above.
  useLayoutEffect(() => {
    const element = output.current;
    if (!element) return;
    if (keepFromBottom.current !== null) {
      element.scrollTop = element.scrollHeight - keepFromBottom.current;
      keepFromBottom.current = null;
    } else if (atBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [shown]);

  const groups = useMemo(() => {
    const recentFirst = (a: LogFile, b: LogFile) =>
      (b.modified ?? 0) - (a.modified ?? 0) || a.name.localeCompare(b.name);
    return [
      {
        title: "Web server and PHP",
        files: files.filter((file) => !file.name.startsWith(PM2_PREFIX)),
      },
      {
        title: "Application (PM2)",
        files: files.filter((file) => file.name.startsWith(PM2_PREFIX)),
      },
    ]
      .filter((group) => group.files.length > 0)
      .map((group) => ({
        title: group.title,
        current: group.files
          .filter((file) => !ROTATED.test(label(file.name)))
          .sort((a, b) => a.name.localeCompare(b.name)),
        rotated: group.files
          .filter((file) => ROTATED.test(label(file.name)))
          .sort(recentFirst),
      }));
  }, [files]);

  const row = (file: LogFile) => (
    <li key={file.name} className="flex items-center gap-2 py-1.5">
      <button
        type="button"
        disabled={file.readable === false || opening !== null}
        onClick={() => void open(file.name)}
        className="min-w-0 flex-1 rounded-lg px-2 py-1.5 text-left transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <code className="block truncate text-sm text-ink">
          {label(file.name)}
        </code>
        <span className="mt-0.5 block text-xs text-slate-500">
          {details(file.size, file.modified) || "Open recent entries"}
        </span>
      </button>
      {opening === file.name ? (
        <LoaderCircle
          className="h-4 w-4 animate-spin text-slate-400"
          aria-label="Opening"
        />
      ) : null}
      {file.readable === false ? (
        <Badge tone="warning">Not readable</Badge>
      ) : null}
      {canWrite ? (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Clear ${label(file.name)}`}
          onClick={() => setClearTarget(file.name)}
        >
          <Trash2 className="h-4 w-4" />
          <span className="hidden sm:inline">Clear</span>
        </Button>
      ) : null}
    </li>
  );

  const status = view
    ? [
        view.legacy
          ? view.truncated
            ? "Showing the most recent part of the log"
            : "Showing the whole log"
          : view.start > 0
            ? `Showing the newest ${formatBytes(view.end - view.start)} of ${formatBytes(view.size)}`
            : "Showing the whole log",
        shown?.count !== null && shown?.count !== undefined
          ? `${shown.count} matching line${shown.count === 1 ? "" : "s"}`
          : null,
        following
          ? "checking for new entries every few seconds, less often while the log is quiet"
          : null,
        view.skipped ? "entries were skipped to catch up" : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <Card>
      <CardHeader
        icon={FileText}
        title="Logs"
        description={`Web server and PHP logs in ${initialData.path ?? "~/logs"}, and PM2 logs in ~/.pm2/logs.`}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refresh()}
            disabled={refreshing}
          >
            <RefreshCw
              className={cn("h-4 w-4", refreshing && "animate-spin")}
            />
            Refresh
          </Button>
        }
      />
      <CardBody className="space-y-5">
        {listError ? (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
          >
            {listError}
          </p>
        ) : null}
        {groups.map((group) => (
          <section key={group.title} aria-label={group.title}>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              {group.title}
            </h3>
            {group.current.length > 0 ? (
              <ul className="mt-1 divide-y divide-slate-100">
                {group.current.map(row)}
              </ul>
            ) : null}
            {group.rotated.length > 0 ? (
              <details className="mt-1">
                <summary className="cursor-pointer rounded-lg px-2 py-1.5 text-sm text-slate-600 hover:bg-slate-50">
                  Older rotated logs ({group.rotated.length})
                </summary>
                <ul className="divide-y divide-slate-100">
                  {group.rotated.map(row)}
                </ul>
              </details>
            ) : null}
          </section>
        ))}
        {files.length === 0 && !listError ? (
          <EmptyState
            icon={FileText}
            title="No logs yet"
            description="Log files appear here once the web server, PHP or PM2 writes them."
          />
        ) : null}
      </CardBody>

      {view && shown ? (
        <Dialog
          title={label(view.name)}
          description={details(view.size, view.modified)}
          onClose={() => {
            setFollowing(false);
            setView(null);
          }}
          size="xl"
          className="max-w-6xl"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[12rem] flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <Input
                aria-label="Search loaded lines"
                placeholder="Search loaded lines"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="pl-9"
              />
            </div>
            {view.legacy ? null : (
              <Button
                variant={following ? "default" : "outline"}
                size="sm"
                aria-pressed={following}
                onClick={() => {
                  atBottom.current = true;
                  setFollowing((value) => !value);
                }}
              >
                {following ? (
                  <Pause className="h-4 w-4" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                {following ? "Following" : "Follow"}
              </Button>
            )}
            {!view.legacy && view.start > 0 ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void loadOlder()}
                disabled={loadingOlder}
              >
                <ArrowUpToLine className="h-4 w-4" />
                Load older
              </Button>
            ) : null}
            <Button variant="outline" size="sm" onClick={download}>
              <Download className="h-4 w-4" />
              Download
            </Button>
          </div>
          <p className="mt-2 text-xs text-slate-500" aria-live="polite">
            {status}
          </p>
          {viewError ? (
            <p
              role="alert"
              className="mt-2 rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-700"
            >
              {viewError}
            </p>
          ) : null}
          <pre
            ref={output}
            tabIndex={0}
            aria-label={`Contents of ${label(view.name)}`}
            onScroll={(event) => {
              const element = event.currentTarget;
              atBottom.current =
                element.scrollHeight -
                  element.scrollTop -
                  element.clientHeight <
                48;
            }}
            className="mt-3 h-[60vh] overflow-auto rounded-xl bg-slate-950 p-4 font-mono text-xs leading-5 text-slate-200"
          >
            {shown.text ||
              (query.trim() ? "No loaded lines match." : "This log is empty.")}
          </pre>
        </Dialog>
      ) : null}

      {clearTarget ? (
        <ConfirmDialog
          title="Clear log"
          message={
            <>
              Permanently remove the current contents of{" "}
              <code>{label(clearTarget)}</code>? Lines already written cannot be
              recovered.
            </>
          }
          confirmText="Clear log"
          variant="danger"
          busy={clearing}
          onConfirm={() => void clear(clearTarget)}
          onCancel={() => setClearTarget(null)}
        />
      ) : null}
    </Card>
  );
}
