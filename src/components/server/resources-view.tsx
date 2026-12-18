"use client";

import { formatBytes, formatUptime } from "@/lib/format";
import React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Cpu,
  ChevronLeft,
  ChevronRight,
  Download,
  HardDrive,
  LoaderCircle,
  MemoryStick,
  RefreshCw,
  Sparkles,
  Search,
  Timer,
  UsersRound,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type {
  ResourceHistoryPoint,
  ServerResources,
  ServerStorageBreakdown,
  ServerStorageCleanupResult,
} from "@/types/cloudpanel";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";

type Metric = "cpu" | "memory" | "disk";
type WebsiteSort = "memory" | "cpu" | "disk" | "domain";

const PAGE_SIZE = 10;

const EMPTY_RESOURCES: ServerResources = {
  generatedAt: "",
  uptimeSeconds: 0,
  cpu: { cores: 1, load1: 0, load5: 0, load15: 0, usedPercent: 0 },
  memory: { totalBytes: 0, usedBytes: 0, availableBytes: 0, usedPercent: 0 },
  swap: { totalBytes: 0, usedBytes: 0 },
  disk: {
    totalBytes: 0,
    usedBytes: 0,
    availableBytes: 0,
    usedPercent: 0,
    mount: "/",
  },
  users: [],
  websites: [],
  shared: { cpuPercent: 0, memoryBytes: 0, processes: 0 },
  system: { cpuPercent: 0, memoryBytes: 0, processes: 0 },
  attribution: { memoryMethod: "pss", note: "" },
};



function gaugeColor(percent: number) {
  return percent >= 90
    ? "bg-red-500"
    : percent >= 70
      ? "bg-amber-500"
      : "bg-panel-600";
}

function Gauge({
  percent,
  className,
}: {
  percent: number;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "h-2 w-full overflow-hidden rounded-full bg-slate-100",
        className,
      )}
    >
      <div
        className={cn(
          "h-full rounded-full transition-all duration-500",
          gaugeColor(percent),
        )}
        style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
      />
    </div>
  );
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// One table cell showing a raw value plus the two shares the user asked for:
// the slice of what's currently used, and the slice of total capacity. The
// gauge fills against capacity (share of total), so a full bar means the box
// is actually saturated — not merely that this row leads the others.
function UsageCell({
  primary,
  shareOfUsed,
  shareOfAvail,
}: {
  primary: string;
  shareOfUsed: number;
  shareOfAvail: number;
}) {
  return (
    <div className="w-32 space-y-1.5 sm:w-40">
      <p className="text-xs font-medium text-slate-600">{primary}</p>
      <Gauge percent={shareOfAvail} />
      <div className="flex items-center justify-between text-[10px] leading-none text-slate-400">
        <span>
          <b className="font-semibold text-slate-600">{round1(shareOfUsed)}%</b>{" "}
          of used
        </span>
        <span>
          <b className="font-semibold text-slate-600">
            {round1(shareOfAvail)}%
          </b>{" "}
          of total
        </span>
      </div>
    </div>
  );
}

type ResourceWebsite = ServerResources["websites"][number];

/** The name the Websites list uses: the first added domain, else the system domain. */
function siteName(entry: ResourceWebsite) {
  return entry.displayDomain || entry.domain;
}

/** Label, then the system domain when an added domain is shown, then `rest`. */
function siteNote(entry: ResourceWebsite, rest: string) {
  return [entry.label, siteName(entry) !== entry.domain ? entry.domain : "", rest]
    .filter(Boolean)
    .join(" · ");
}

// Lightweight SVG area chart over the sampled history (values are 0–100%).
// `overlay` draws a second, dashed series (CPU steal) over the points that have it.
// With `onSelect` the chart is interactive: hovering or the arrow keys show the
// value under the cursor, and a click or Enter picks that point.
function HistoryChart({
  points,
  accessor,
  overlay,
  height = 120,
  showAxis = true,
  valueLabel = "Usage",
  overlayLabel = "Steal",
  hourly = false,
  selected,
  onSelect,
}: {
  points: ResourceHistoryPoint[];
  accessor: (point: ResourceHistoryPoint) => number;
  overlay?: (point: ResourceHistoryPoint) => number | undefined;
  height?: number;
  showAxis?: boolean;
  valueLabel?: string;
  overlayLabel?: string;
  /** Points are hourly averages: label times as hours. */
  hourly?: boolean;
  /** Time of the picked point, marked on the chart. */
  selected?: number;
  onSelect?: (point: ResourceHistoryPoint) => void;
}) {
  const [cursor, setCursor] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const count = points.length;
  useEffect(() => {
    setCursor((index) => (index === null ? null : Math.min(index, count - 1)));
  }, [count]);
  if (count < 2)
    return (
      <div className="grid h-24 place-items-center rounded-xl border border-dashed border-slate-200 text-xs text-slate-400">
        Collecting history — check back later.
      </div>
    );
  const width = 600;
  const first = points[0].t;
  const span = Math.max(1, points[count - 1].t - first);
  // Hourly history spans days: label it by date.
  const byDate = span > 36 * 3_600_000;
  const xOf = (t: number) => ((t - first) / span) * width;
  const yOf = (value: number) => height - (Math.max(0, Math.min(100, value)) / 100) * height;
  const coords = points.map((point) => ({ x: xOf(point.t), y: yOf(accessor(point)) }));
  const line = coords
    .map((c, i) => `${i ? "L" : "M"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");
  const area = `${line} L${width},${height} L0,${height} Z`;
  const overlayLine = overlay
    ? points
        .flatMap((point) => {
          const value = overlay(point);
          if (value === undefined) return [];
          return [`${xOf(point.t).toFixed(1)},${yOf(value).toFixed(1)}`];
        })
        .map((c, i) => `${i ? "L" : "M"}${c}`)
        .join(" ")
    : "";
  const label = (t: number) =>
    byDate
      ? new Date(t).toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
        })
      : new Date(t).toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
        });
  const interactive = Boolean(onSelect);
  const selectedIndex =
    selected === undefined ? -1 : points.findIndex((point) => point.t === selected);
  // The point nearest to a horizontal position (0–1) in the plot.
  const nearest = (ratio: number) => {
    const t = first + Math.max(0, Math.min(1, ratio)) * span;
    let low = 0;
    let high = count - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (points[middle].t < t) low = middle;
      else high = middle;
    }
    return t - points[low].t <= points[high].t - t ? low : high;
  };
  const fromPointer = (clientX: number) => {
    const box = plot.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return null;
    return nearest((clientX - box.left) / box.width);
  };
  const active = cursor === null ? null : points[cursor];
  const describe = (point: ResourceHistoryPoint) => {
    const steal = overlay?.(point);
    return [
      historyTime(point.t, hourly),
      `${valueLabel} ${accessor(point)}%`,
      steal === undefined ? "" : `${overlayLabel} ${steal}%`,
    ]
      .filter(Boolean)
      .join(", ");
  };
  const marker = (index: number, tone: "cursor" | "selected") => {
    const point = points[index];
    const left = `${(xOf(point.t) / width) * 100}%`;
    return (
      <React.Fragment key={tone}>
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0 w-px -translate-x-1/2",
            tone === "cursor" ? "bg-slate-400/70" : "bg-panel-600",
          )}
          style={{ left }}
        />
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow",
            tone === "cursor" ? "bg-slate-700" : "bg-panel-600",
          )}
          style={{ left, top: `${(yOf(accessor(point)) / height) * 100}%` }}
        />
      </React.Fragment>
    );
  };
  const tooltipSide = active
    ? xOf(active.t) / width < 0.25
      ? "left"
      : xOf(active.t) / width > 0.75
        ? "right"
        : "center"
    : "center";
  const svg = (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="block h-28 w-full sm:h-32"
      preserveAspectRatio="none"
      role={interactive ? undefined : "img"}
      aria-label={interactive ? undefined : "Usage history chart"}
      aria-hidden={interactive || undefined}
    >
      {[25, 50, 75].map((percent) => (
        <line
          key={percent}
          x1="0"
          x2={width}
          y1={height - (percent / 100) * height}
          y2={height - (percent / 100) * height}
          stroke="#e2e8f0"
          strokeWidth="1"
          strokeDasharray="4 4"
        />
      ))}
      <path d={area} fill="currentColor" className="text-panel-500/15" />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
        className="text-panel-600"
      />
      {overlayLine && (
        <path
          d={overlayLine}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="5 3"
          vectorEffect="non-scaling-stroke"
          className="text-amber-500"
        >
          <title>CPU steal</title>
        </path>
      )}
    </svg>
  );
  return (
    <div>
      {interactive ? (
        <div
          ref={plot}
          role="slider"
          tabIndex={0}
          aria-label="History chart: arrow keys move through time, Enter opens a snapshot"
          aria-valuemin={0}
          aria-valuemax={count - 1}
          aria-valuenow={cursor ?? (selectedIndex >= 0 ? selectedIndex : count - 1)}
          aria-valuetext={describe(
            points[cursor ?? (selectedIndex >= 0 ? selectedIndex : count - 1)],
          )}
          className="relative cursor-crosshair touch-pan-y rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500 focus-visible:ring-offset-2"
          onPointerMove={(event) => setCursor(fromPointer(event.clientX))}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setCursor(null);
          }}
          onClick={(event) => {
            const index = fromPointer(event.clientX);
            if (index === null) return;
            setCursor(index);
            onSelect?.(points[index]);
          }}
          onFocus={() =>
            setCursor((index) => index ?? (selectedIndex >= 0 ? selectedIndex : count - 1))
          }
          onBlur={() => setCursor(null)}
          onKeyDown={(event) => {
            const current = cursor ?? (selectedIndex >= 0 ? selectedIndex : count - 1);
            const step = event.shiftKey || event.key.startsWith("Page") ? 10 : 1;
            const moves: Record<string, number> = {
              ArrowLeft: current - step,
              ArrowDown: current - step,
              PageDown: current - step,
              ArrowRight: current + step,
              ArrowUp: current + step,
              PageUp: current + step,
              Home: 0,
              End: count - 1,
            };
            if (event.key in moves) {
              event.preventDefault();
              setCursor(Math.max(0, Math.min(count - 1, moves[event.key])));
            } else if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setCursor(current);
              onSelect?.(points[current]);
            }
          }}
        >
          {svg}
          {selectedIndex >= 0 && marker(selectedIndex, "selected")}
          {cursor !== null && cursor !== selectedIndex && marker(cursor, "cursor")}
          {active && (
            <div
              role="tooltip"
              className="pointer-events-none absolute bottom-full z-10 mb-2 whitespace-nowrap rounded-lg bg-slate-900 px-2.5 py-1.5 text-[11px] leading-4 text-white shadow-lg"
              style={{
                left: `${(xOf(active.t) / width) * 100}%`,
                transform: {
                  left: "translateX(-8px)",
                  center: "translateX(-50%)",
                  right: "translateX(calc(-100% + 8px))",
                }[tooltipSide],
              }}
            >
              <p className="font-semibold">{historyTime(active.t, hourly)}</p>
              <p>
                {valueLabel} {accessor(active)}%
                {overlay?.(active) !== undefined && (
                  <span className="text-amber-300">
                    {" "}
                    · {overlayLabel} {overlay(active)}%
                  </span>
                )}
              </p>
            </div>
          )}
        </div>
      ) : (
        svg
      )}
      {showAxis && (
        <div className="mt-1 flex justify-between text-[10px] text-slate-400">
          <span>{label(points[0].t)}</span>
          <span>{label(points[Math.floor(count / 2)].t)}</span>
          <span>{label(points[count - 1].t)}</span>
        </div>
      )}
    </div>
  );
}

/** A history point's time; hourly points name their hour. */
function historyTime(t: number, hourly: boolean) {
  const date = new Date(t);
  const time = date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return hourly
    ? `${time}–${new Date(t + 3_600_000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`
    : time;
}

function StatCard({
  icon: Icon,
  label,
  value,
  detail,
  percent,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  detail: string;
  percent?: number;
  onClick?: () => void;
}) {
  const Wrapper = onClick ? "button" : "div";
  return (
    <Wrapper
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "rounded-2xl border border-white/60 bg-white/70 p-5 text-left shadow-card backdrop-blur-md",
        onClick &&
          "hover:border-panel-300 transition hover:-translate-y-0.5 hover:shadow-card-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="grid h-10 w-10 place-items-center rounded-xl bg-panel-50 text-panel-600">
          <Icon className="h-5 w-5" />
        </span>
        {percent !== undefined && (
          <span
            className={cn(
              "rounded-full px-2.5 py-1 text-xs font-bold",
              percent >= 90
                ? "bg-red-50 text-red-600"
                : percent >= 70
                  ? "bg-amber-50 text-amber-700"
                  : "bg-emerald-50 text-emerald-700",
            )}
          >
            {percent}%
          </span>
        )}
      </div>
      <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">
        {label}
      </p>
      <p className="mt-1 text-lg font-bold text-ink sm:text-xl">{value}</p>
      <p className="mt-0.5 truncate text-xs text-slate-500">{detail}</p>
      {percent !== undefined && <Gauge percent={percent} className="mt-3" />}
      {onClick && (
        <p className="mt-2 text-[11px] font-semibold text-panel-600">
          View details →
        </p>
      )}
    </Wrapper>
  );
}

// One poll a minute matches the sampler and the server's 55-second snapshot
// cache; the history limits match the sampler's (24 hours, 30 days).
const POLL_MS = 60_000;
const MAX_MINUTE_POINTS = 1_440;
const MAX_HOURLY_POINTS = 720;

// History ranges: the minute samples cover 24 hours, the hourly averages 30
// days (`resource-history.ts`), so no range reaches past what is stored.
type Timeframe = "1h" | "6h" | "24h" | "7d" | "30d";
const TIMEFRAMES: {
  value: Timeframe;
  button: string;
  heading: string;
  history: string;
  ms: number;
  hourly: boolean;
}[] = [
  { value: "1h", button: "1 hour", heading: "Last hour", history: "1 hour", ms: 3_600_000, hourly: false },
  { value: "6h", button: "6 hours", heading: "Last 6 hours", history: "6 hours", ms: 6 * 3_600_000, hourly: false },
  { value: "24h", button: "24 hours", heading: "Last 24 hours", history: "24 hours", ms: 24 * 3_600_000, hourly: false },
  { value: "7d", button: "7 days", heading: "Last 7 days", history: "7 days, hourly averages", ms: 7 * 86_400_000, hourly: true },
  { value: "30d", button: "30 days", heading: "Last 30 days", history: "30 days, hourly averages", ms: 30 * 86_400_000, hourly: true },
];

function TimeframePicker({
  value,
  onChange,
}: {
  value: Timeframe;
  onChange: (value: Timeframe) => void;
}) {
  return (
    <div
      role="group"
      aria-label="History range"
      className="flex flex-wrap rounded-lg bg-slate-100 p-0.5 text-xs font-semibold"
    >
      {TIMEFRAMES.map((entry) => (
        <button
          key={entry.value}
          type="button"
          aria-pressed={value === entry.value}
          onClick={() => onChange(entry.value)}
          className={
            value === entry.value
              ? "rounded-md bg-white px-2 py-1 text-ink shadow-sm sm:px-2.5"
              : "rounded-md px-2 py-1 text-slate-500 hover:text-ink sm:px-2.5"
          }
        >
          {entry.button}
        </button>
      ))}
    </div>
  );
}

/** The values the history kept for one moment, for the chart's snapshot. */
function HistorySnapshot({
  point,
  hourly,
  onClose,
}: {
  point: ResourceHistoryPoint;
  hourly: boolean;
  onClose: () => void;
}) {
  const facts = [
    { label: "CPU", value: `${point.cpu}%` },
    ...(point.steal !== undefined
      ? [{ label: "Steal", value: `${point.steal}%` }]
      : []),
    ...(point.stealMax !== undefined
      ? [{ label: "Worst minute steal", value: `${point.stealMax}%` }]
      : []),
    ...(point.load1 !== undefined
      ? [
          { label: "Load 1m", value: String(point.load1) },
          { label: "Load 5m", value: String(point.load5 ?? "–") },
          { label: "Load 15m", value: String(point.load15 ?? "–") },
        ]
      : []),
    { label: "Memory", value: `${point.mem}%` },
    { label: "Disk", value: `${point.disk}%` },
  ];
  return (
    <section
      aria-label="Snapshot"
      className="rounded-xl border border-panel-200 bg-panel-50/40 p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-bold text-slate-700">
            Snapshot · {historyTime(point.t, hourly)}
          </h4>
          <p className="mt-0.5 text-xs text-slate-500">
            {hourly
              ? "Averages over this hour, as the history kept them."
              : "The one-minute sample the history kept for this moment."}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={onClose}
          aria-label="Close snapshot"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {facts.map((fact) => (
          <div
            key={fact.label}
            className="rounded-lg border border-slate-200/70 bg-white/70 p-2.5"
          >
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              {fact.label}
            </p>
            <p className="mt-0.5 text-sm font-bold text-ink">{fact.value}</p>
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-slate-500">
        {point.load1 === undefined &&
          "Load averages were not recorded for this moment; samples keep them from v0.1.380 on. "}
        Top consumers are measured live and are not kept in the history, so
        they cannot be shown for this moment.
      </p>
    </section>
  );
}

function mergePoints(
  points: ResourceHistoryPoint[],
  next: ResourceHistoryPoint[],
  max: number,
) {
  if (!next.length) return points;
  const first = next[0].t;
  return [...points.filter((point) => point.t < first), ...next].slice(-max);
}

export function ResourcesView({
  initialData,
  initialHistory,
  initialHourly = [],
  canReclaimStorage = false,
}: {
  initialData: ServerResources | null;
  initialHistory: ResourceHistoryPoint[];
  /** Hourly averages for 30 days; older servers send none. */
  initialHourly?: ResourceHistoryPoint[];
  canReclaimStorage?: boolean;
}) {
  const [data, setData] = useState(initialData ?? EMPTY_RESOURCES);
  const [history, setHistory] = useState(initialHistory);
  const [hourly, setHourly] = useState(initialHourly);
  const [timeframe, setTimeframeState] = useState<Timeframe>("24h");
  const frame = TIMEFRAMES.find((entry) => entry.value === timeframe)!;
  const range = frame.hourly ? "month" : "day";
  const chartPoints = useMemo(() => {
    const source = frame.hourly ? hourly : history;
    const newestT = source.at(-1)?.t ?? 0;
    return source.filter((point) => point.t > newestT - frame.ms);
  }, [frame, history, hourly]);
  // When the panel has sampled for less than the range, say from when.
  const coverageStart =
    chartPoints.length > 1 &&
    chartPoints[0].t - (chartPoints.at(-1)!.t - frame.ms) >
      (frame.hourly ? 2 * 3_600_000 : 5 * 60_000)
      ? chartPoints[0].t
      : null;
  const [snapshot, setSnapshot] = useState<ResourceHistoryPoint | null>(null);
  const setTimeframe = (value: Timeframe) => {
    setTimeframeState(value);
    setSnapshot(null);
  };
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(initialData !== null);
  const [loadError, setLoadError] = useState("");
  const [detail, setDetail] = useState<Metric | null>(null);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [activeOnly, setActiveOnly] = useState(false);
  const [sort, setSort] = useState<WebsiteSort>("memory");
  const [page, setPage] = useState(1);
  const [storage, setStorage] = useState<ServerStorageBreakdown | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupConfirm, setCleanupConfirm] = useState(false);
  const [lastCleanup, setLastCleanup] =
    useState<ServerStorageCleanupResult | null>(null);

  // The newest points this page holds; polls ask only for newer ones.
  const newest = useRef({ minute: 0, hour: 0 });
  useEffect(() => {
    newest.current = {
      minute: history.at(-1)?.t ?? 0,
      hour: hourly.at(-1)?.t ?? 0,
    };
  }, [history, hourly]);

  const refresh = useCallback(
    async (silent = false) => {
      if (!silent) setBusy(true);
      try {
        const { minute, hour } = newest.current;
        const query =
          minute || hour ? `?since=${minute}&hourlySince=${hour}` : "";
        const result = await fetch(`/api/server/resources${query}`, {
          cache: "no-store",
        }).then((r) => r.json());
        if (!result.success)
          throw new Error(
            result.error?.message || "Resources could not be loaded.",
          );
        setData(result.data.resources as ServerResources);
        const nextHistory = (result.data.history ?? []) as ResourceHistoryPoint[];
        const nextHourly = (result.data.hourly ?? []) as ResourceHistoryPoint[];
        if (result.data.delta) {
          setHistory((points) => mergePoints(points, nextHistory, MAX_MINUTE_POINTS));
          setHourly((points) => mergePoints(points, nextHourly, MAX_HOURLY_POINTS));
        } else {
          setHistory(nextHistory);
          setHourly(nextHourly);
        }
        setLoaded(true);
        setLoadError("");
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Resources could not be loaded.";
        if (!loaded) setLoadError(message);
        if (!silent) toast.error(message);
      } finally {
        if (!silent) setBusy(false);
      }
    },
    [loaded],
  );

  const loadStorage = useCallback(
    async (force = false) => {
      setStorageBusy(true);
      setStorageError("");
      try {
        const result = await fetch("/api/server/storage", {
          method: force ? "POST" : "GET",
          cache: "no-store",
        }).then((response) => response.json());
        if (!result.success)
          throw new Error(
            result.error?.message || "Storage analysis could not be loaded.",
          );
        setStorage(result.data.storage as ServerStorageBreakdown);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Storage analysis could not be loaded.";
        setStorageError(message);
        if (force) toast.error(message);
      } finally {
        setStorageBusy(false);
      }
    },
    [],
  );

  const reclaimStorage = useCallback(async () => {
    setCleanupBusy(true);
    try {
      const result = await fetch("/api/server/storage/reclaim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "RECLAIM BUILD CACHE" }),
      }).then((response) => response.json());
      if (!result.success)
        throw new Error(
          result.error?.message ||
            "Build-cache cleanup could not be completed.",
        );
      const cleanup = result.data.cleanup as ServerStorageCleanupResult;
      setLastCleanup(cleanup);
      toast.success(
        `Recovered ${formatBytes(cleanup.reclaimedBytes)} of server storage.`,
      );
      await loadStorage(true);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Build-cache cleanup could not be completed.",
      );
    } finally {
      setCleanupBusy(false);
    }
  }, [loadStorage]);

  // Render the route immediately, then load the privileged process snapshot.
  // A short server cache collapses concurrent viewers and polling requests.
  useEffect(() => {
    if (!loaded) void refresh(true);
    const interval = setInterval(() => {
      if (!document.hidden) void refresh(true);
    }, POLL_MS);
    return () => clearInterval(interval);
  }, [loaded, refresh]);

  useEffect(() => {
    if (detail === "disk" && !storage && !storageBusy && !storageError)
      void loadStorage();
  }, [detail, loadStorage, storage, storageBusy, storageError]);

  const maxMemory = Math.max(
    1,
    ...data.websites.map((entry) => entry.memoryBytes),
  );
  const maxDisk = Math.max(
    1,
    ...data.websites.map((entry) => entry.diskBytes ?? 0),
  );

  // Denominators for the two per-row shares. "Used" totals are the sum across
  // listed users (so a row's share is its slice of the attributed pie);
  // "capacity" totals are the machine's full headroom for that resource. CPU is
  // in ps per-core units, so full capacity is cores × 100.
  const cpuCapacity = Math.max(1, data.cpu.cores * 100);
  const cpuUsedTotal = Math.max(1, data.cpu.usedPercent * data.cpu.cores);
  const memCapacity = Math.max(1, data.memory.totalBytes);
  const memUsedTotal = Math.max(1, data.memory.usedBytes);
  const diskCapacity = Math.max(1, data.disk.totalBytes);
  const diskUsedTotal = Math.max(1, data.disk.usedBytes);

  const websiteTypes = useMemo(
    () => [...new Set(data.websites.map((entry) => entry.type))].sort(),
    [data.websites],
  );
  const filteredWebsites = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return [...data.websites]
      .filter((entry) => typeFilter === "all" || entry.type === typeFilter)
      .filter(
        (entry) =>
          !activeOnly ||
          entry.processes > 0 ||
          entry.cpuPercent > 0 ||
          entry.memoryBytes > 0,
      )
      .filter(
        (entry) =>
          !needle ||
          entry.domain.includes(needle) ||
          siteName(entry).toLowerCase().includes(needle) ||
          (entry.label ?? "").toLowerCase().includes(needle) ||
          entry.siteUser.toLowerCase().includes(needle),
      )
      .sort((a, b) => {
        if (sort === "domain") return siteName(a).localeCompare(siteName(b));
        if (sort === "cpu")
          return (
            b.cpuPercent - a.cpuPercent || a.domain.localeCompare(b.domain)
          );
        if (sort === "disk")
          return (
            (b.diskBytes ?? -1) - (a.diskBytes ?? -1) ||
            a.domain.localeCompare(b.domain)
          );
        return (
          b.memoryBytes - a.memoryBytes || a.domain.localeCompare(b.domain)
        );
      });
  }, [activeOnly, data.websites, query, sort, typeFilter]);
  const pageCount = Math.max(1, Math.ceil(filteredWebsites.length / PAGE_SIZE));
  const visibleWebsites = filteredWebsites.slice(
    (page - 1) * PAGE_SIZE,
    page * PAGE_SIZE,
  );

  useEffect(() => setPage(1), [activeOnly, query, sort, typeFilter]);
  useEffect(
    () => setPage((current) => Math.min(current, pageCount)),
    [pageCount],
  );

  const latestSteal = history.at(-1)?.steal;
  const metricConfig: Record<
    Metric,
    {
      title: string;
      icon: React.ComponentType<{ className?: string }>;
      percent: number;
      accessor: (point: ResourceHistoryPoint) => number;
      overlay?: (point: ResourceHistoryPoint) => number | undefined;
      facts: { label: string; value: string }[];
      consumers: {
        name: string;
        note: string;
        value: string;
        percent: number;
      }[];
    }
  > = useMemo(
    () => ({
      cpu: {
        title: "CPU usage",
        icon: Cpu,
        percent: data.cpu.usedPercent,
        accessor: (point) => point.cpu,
        overlay: (point) => point.steal,
        facts: [
          { label: "Cores", value: String(data.cpu.cores) },
          { label: "Load 1m", value: String(data.cpu.load1) },
          { label: "Load 5m", value: String(data.cpu.load5) },
          { label: "Load 15m", value: String(data.cpu.load15) },
          ...(latestSteal !== undefined
            ? [{ label: "Steal", value: `${latestSteal}%` }]
            : []),
        ],
        // Websites, then the CPU no website owns, so the list accounts for
        // all process CPU: shared site users, host services, and processes
        // that started and exited between two measurements.
        consumers: (() => {
          const rows = [
            ...[...data.websites]
              .sort((a, b) => b.cpuPercent - a.cpuPercent)
              // Every website using CPU, so the rows add up to the total.
              .filter((entry) => entry.cpuPercent > 0)
              .map((entry) => ({
                name: siteName(entry),
                note: siteNote(entry, `${entry.type} · ${entry.processes} processes`),
                cpu: entry.cpuPercent,
              })),
            ...(
              [
                ["Shared website processes", `site users shared by several websites · ${data.shared.processes} processes`, data.shared.cpuPercent],
                ["System", `host services such as the database, web server, Docker and this panel · ${data.system.processes} processes`, data.system.cpuPercent],
                ["Short-lived processes", "started and exited between two measurements, mostly PHP workers; their website cannot be known", data.untracked?.cpuPercent ?? 0],
                ["Steal and interrupts", "CPU time the host took (steal) or hardware interrupts used; no process ran", data.untracked?.stealAndInterruptsPercent ?? 0],
              ] as const
            )
              .filter(([, , cpu]) => cpu > 0)
              .map(([name, note, cpu]) => ({ name, note, cpu })),
          ];
          const top = Math.max(1, ...rows.map((row) => row.cpu));
          return rows.map((row) => ({
            name: row.name,
            note: row.note,
            value: `${row.cpu}%`,
            percent: (row.cpu / top) * 100,
          }));
        })(),
      },
      memory: {
        title: "Memory usage",
        icon: MemoryStick,
        percent: data.memory.usedPercent,
        accessor: (point) => point.mem,
        facts: [
          { label: "Total", value: formatBytes(data.memory.totalBytes) },
          { label: "Used", value: formatBytes(data.memory.usedBytes) },
          {
            label: "Available",
            value: formatBytes(data.memory.availableBytes),
          },
          {
            label: "Swap",
            value: data.swap.totalBytes
              ? `${formatBytes(data.swap.usedBytes)} / ${formatBytes(data.swap.totalBytes)}`
              : "none",
          },
        ],
        consumers: [...data.websites]
          .sort((a, b) => b.memoryBytes - a.memoryBytes)
          .filter((entry) => entry.memoryBytes > 0)
          .slice(0, 10)
          .map((entry) => ({
            name: siteName(entry),
            note: siteNote(entry, `${entry.type} · ${entry.processes} processes`),
            value: formatBytes(entry.memoryBytes),
            percent: (entry.memoryBytes / maxMemory) * 100,
          })),
      },
      disk: {
        title: "Disk usage",
        icon: HardDrive,
        percent: data.disk.usedPercent,
        accessor: (point) => point.disk,
        facts: [
          { label: "Mount", value: data.disk.mount },
          { label: "Total", value: formatBytes(data.disk.totalBytes) },
          { label: "Used", value: formatBytes(data.disk.usedBytes) },
          { label: "Free", value: formatBytes(data.disk.availableBytes) },
        ],
        consumers: [...data.websites]
          .filter((entry) => (entry.diskBytes ?? 0) > 0)
          .sort((a, b) => (b.diskBytes ?? 0) - (a.diskBytes ?? 0))
          .slice(0, 10)
          .map((entry) => ({
            name: siteName(entry),
            note: siteNote(
              entry,
              entry.diskShared ? "shared application root" : "application root",
            ),
            value: formatBytes(entry.diskBytes ?? 0),
            percent: ((entry.diskBytes ?? 0) / maxDisk) * 100,
          })),
      },
    }),
    [data, latestSteal, maxMemory, maxDisk],
  );

  const active = detail ? metricConfig[detail] : null;
  // A snapshot belongs to the dialog it was picked in.
  useEffect(() => setSnapshot(null), [detail]);
  const latestSample = history.at(-1);

  return (
    <div className="w-full space-y-5">
      <PageHeader
        title="Server resources"
        description={
          loaded
            ? "Live server totals with conservative, evidence-based usage for each website."
            : "Showing the latest sampled totals and history while website usage is measured."
        }
        actions={
          <>
          {loaded && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
            </span>
            Live
          </span>
          )}
          <Button
            variant="outline"
            onClick={() => void refresh()}
            disabled={busy}
          >
            {busy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}{" "}
            Refresh
          </Button>
          </>
        }
      />

      {loaded ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            icon={Cpu}
            label="CPU"
            value={`${data.cpu.usedPercent}% of ${data.cpu.cores} cores`}
            detail={`Load ${data.cpu.load1} / ${data.cpu.load5} / ${data.cpu.load15}`}
            percent={data.cpu.usedPercent}
            onClick={() => setDetail("cpu")}
          />
          <StatCard
            icon={MemoryStick}
            label="Memory"
            value={`${formatBytes(data.memory.usedBytes)} used`}
            detail={`${formatBytes(data.memory.availableBytes)} available of ${formatBytes(data.memory.totalBytes)}`}
            percent={data.memory.usedPercent}
            onClick={() => setDetail("memory")}
          />
          <StatCard
            icon={HardDrive}
            label={`Disk (${data.disk.mount})`}
            value={`${formatBytes(data.disk.usedBytes)} used`}
            detail={`${formatBytes(data.disk.availableBytes)} free of ${formatBytes(data.disk.totalBytes)}`}
            percent={data.disk.usedPercent}
            onClick={() => setDetail("disk")}
          />
          <StatCard
            icon={Timer}
            label="Uptime"
            value={formatUptime(data.uptimeSeconds)}
            detail={`Since ${new Date(Date.now() - data.uptimeSeconds * 1000).toLocaleDateString()}`}
          />
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {(
            [
              [Cpu, "CPU", latestSample?.cpu],
              [MemoryStick, "Memory", latestSample?.mem],
              [HardDrive, "Disk", latestSample?.disk],
            ] as const
          ).map(([icon, label, value]) => (
            <StatCard
              key={label}
              icon={icon}
              label={label}
              value={value === undefined ? "Measuring…" : `${Math.round(value)}% used`}
              detail={
                latestSample
                  ? `Sampled ${new Date(latestSample.t).toLocaleTimeString()}`
                  : "Waiting for the first sample"
              }
              percent={value === undefined ? undefined : Math.round(value)}
            />
          ))}
          <StatCard icon={Timer} label="Uptime" value="Measuring…" detail="Loads with live values" />
        </div>
      )}

      <section className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md sm:p-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-bold">{frame.heading}</h3>
            <TimeframePicker value={timeframe} onChange={setTimeframe} />
          </div>
          <div className="flex gap-4 text-xs text-slate-500">
            <span>CPU {data.cpu.usedPercent}%</span>
            <span>Memory {data.memory.usedPercent}%</span>
            <span>Disk {data.disk.usedPercent}%</span>
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          {(["cpu", "memory", "disk"] as Metric[]).map((metric) => (
            <button
              key={metric}
              type="button"
              onClick={() => setDetail(metric)}
              className="hover:border-panel-300 rounded-xl border border-slate-200/70 bg-white/60 p-3 text-left transition"
            >
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                {metric === "cpu"
                  ? "CPU"
                  : metric === "memory"
                    ? "Memory"
                    : "Disk"}
              </p>
              <HistoryChart
                points={chartPoints}
                accessor={metricConfig[metric].accessor}
                overlay={metricConfig[metric].overlay}
                height={80}
                showAxis={false}
              />
            </button>
          ))}
        </div>
      </section>

      {loaded ? (
        <>
      <section className="overflow-hidden rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
        <div className="border-b border-slate-200/70 px-5 py-4">
          <div className="flex items-start gap-3">
            <UsersRound className="mt-0.5 h-5 w-5 text-panel-600" />
            <div>
              <h3 className="font-bold">Website resource usage</h3>
              <p className="mt-0.5 text-sm text-slate-500">
                {data.attribution.memoryMethod === "pss"
                  ? "Shared memory is counted proportionally. "
                  : "The kernel did not expose proportional memory for every process, so memory uses RSS fallback. "}
                Ambiguous processes stay in Shared or System instead of being
                guessed.
              </p>
            </div>
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(220px,1fr)_180px_180px_auto]">
            <label className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <Input
                aria-label="Search websites"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search website or site user"
                className="pl-9"
              />
            </label>
            <select
              aria-label="Filter by website type"
              value={typeFilter}
              onChange={(event) => setTypeFilter(event.target.value)}
              className="h-10 rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-700"
            >
              <option value="all">All website types</option>
              {websiteTypes.map((type) => (
                <option key={type} value={type}>
                  {type.replace("-", " ")}
                </option>
              ))}
            </select>
            <select
              aria-label="Sort websites"
              value={sort}
              onChange={(event) => setSort(event.target.value as WebsiteSort)}
              className="h-10 rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-700"
            >
              <option value="memory">Highest memory</option>
              <option value="cpu">Highest CPU</option>
              <option value="disk">Highest disk</option>
              <option value="domain">Website name</option>
            </select>
            <label className="flex h-10 items-center gap-2 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium text-slate-600">
              <input
                type="checkbox"
                checked={activeOnly}
                onChange={(event) => setActiveOnly(event.target.checked)}
              />
              Active only
            </label>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="border-b bg-slate-50/70 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Website</th>
                <th className="px-4 py-3 font-semibold">Type</th>
                <th className="px-4 py-3 font-semibold">CPU</th>
                <th className="px-4 py-3 font-semibold">Memory</th>
                <th className="px-4 py-3 font-semibold">Disk</th>
                <th className="px-4 py-3 text-right font-semibold">
                  Processes
                </th>
              </tr>
              <tr>
                <th className="px-5 pb-2"></th>
                <th className="px-4 pb-2"></th>
                <th
                  className="px-4 pb-2 text-[10px] font-normal normal-case tracking-normal text-slate-400"
                  colSpan={3}
                >
                  bar &amp; right = share of server capacity · left = share of
                  current server usage
                </th>
                <th className="px-4 pb-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visibleWebsites.map((entry) => (
                <tr key={entry.domain} className="hover:bg-panel-50/30">
                  <td className="px-5 py-3">
                    <div className="flex items-center gap-3">
                      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-panel-50 text-xs font-bold text-panel-700">
                        {siteName(entry).slice(0, 2).toUpperCase()}
                      </span>
                      <div className="min-w-0">
                        <p className="max-w-64 truncate font-semibold text-ink">
                          {siteName(entry)}
                        </p>
                        <p className="max-w-64 truncate text-xs text-slate-400">
                          {siteNote(entry, entry.siteUser)}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold capitalize text-slate-600">
                      {entry.type.replace("-", " ")}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <UsageCell
                      primary={`${entry.cpuPercent}%`}
                      shareOfUsed={(entry.cpuPercent / cpuUsedTotal) * 100}
                      shareOfAvail={(entry.cpuPercent / cpuCapacity) * 100}
                    />
                  </td>
                  <td className="px-4 py-3">
                    <UsageCell
                      primary={formatBytes(entry.memoryBytes)}
                      shareOfUsed={(entry.memoryBytes / memUsedTotal) * 100}
                      shareOfAvail={(entry.memoryBytes / memCapacity) * 100}
                    />
                  </td>
                  <td className="px-4 py-3">
                    {entry.diskBytes != null ? (
                      <div>
                        <UsageCell
                          primary={formatBytes(entry.diskBytes)}
                          shareOfUsed={(entry.diskBytes / diskUsedTotal) * 100}
                          shareOfAvail={(entry.diskBytes / diskCapacity) * 100}
                        />
                        {entry.diskShared && (
                          <p className="mt-1 text-[10px] font-medium text-amber-600">
                            shared application root
                          </p>
                        )}
                      </div>
                    ) : (
                      <span className="text-xs text-slate-400">Measuring…</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-medium text-slate-600">
                    {entry.processes}
                  </td>
                </tr>
              ))}
              {!visibleWebsites.length && (
                <tr>
                  <td
                    colSpan={7}
                    className="px-5 py-10 text-center text-sm text-slate-400"
                  >
                    No websites match these filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-sm text-slate-500">
          <span>
            {filteredWebsites.length} website
            {filteredWebsites.length === 1 ? "" : "s"}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="icon"
              aria-label="Previous page"
              disabled={page <= 1}
              onClick={() => setPage((current) => current - 1)}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="min-w-24 text-center">
              Page {page} of {pageCount}
            </span>
            <Button
              variant="outline"
              size="icon"
              aria-label="Next page"
              disabled={page >= pageCount}
              onClick={() => setPage((current) => current + 1)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </section>

      <section className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            System
          </p>
          <p className="mt-2 text-sm font-semibold text-slate-700">
            {data.system.cpuPercent}% CPU ·{" "}
            {formatBytes(data.system.memoryBytes)} memory ·{" "}
            {data.system.processes} processes
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Host services and processes with no safe website match.
          </p>
        </div>
        <div className="rounded-2xl border border-white/60 bg-white/70 p-5 shadow-card backdrop-blur-md">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Shared website processes
          </p>
          <p className="mt-2 text-sm font-semibold text-slate-700">
            {data.shared.cpuPercent}% CPU ·{" "}
            {formatBytes(data.shared.memoryBytes)} memory ·{" "}
            {data.shared.processes} processes
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Owned by a site user shared by multiple websites, without enough
            evidence for an honest split.
          </p>
        </div>
        <p className="text-xs leading-5 text-slate-400 sm:col-span-2">
          {data.attribution.note}
        </p>
      </section>
        </>
      ) : (
      <section className="grid min-h-56 place-items-center rounded-2xl border border-white/60 bg-white/70 p-8 text-center shadow-card backdrop-blur-md">
        {loadError ? (
          <div className="max-w-md">
            <p className="font-semibold text-slate-700">
              Resource data is temporarily unavailable.
            </p>
            <p className="mt-1 text-sm text-slate-500">{loadError}</p>
            <Button
              className="mt-4"
              onClick={() => void refresh()}
              disabled={busy}
            >
              {busy ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}{" "}
              Try again
            </Button>
          </div>
        ) : (
          <div>
            <LoaderCircle className="mx-auto h-7 w-7 animate-spin text-panel-600" />
            <p className="mt-3 font-semibold text-slate-700">
              Measuring website usage…
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Totals and history are shown above; per-website usage can take a
              moment.
            </p>
          </div>
        )}
      </section>
      )}

      {active &&
        detail &&
        createPortal(
          <div
            className="fixed inset-0 z-[80] flex items-end justify-center bg-slate-950/40 backdrop-blur-sm sm:items-center sm:p-4"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setDetail(null);
            }}
          >
            <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
              <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4 sm:px-6">
                <div className="flex items-center gap-3">
                  <span className="grid h-10 w-10 place-items-center rounded-xl bg-panel-50 text-panel-600">
                    <active.icon className="h-5 w-5" />
                  </span>
                  <div>
                    <h3 className="text-lg font-bold text-ink">
                      {active.title}
                    </h3>
                    <p className="text-xs text-slate-500">
                      Currently at {active.percent}%
                    </p>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setDetail(null)}
                  aria-label="Close details"
                >
                  <X className="h-5 w-5" />
                </Button>
              </div>
              <div className="space-y-5 overflow-y-auto p-5 sm:p-6">
                <Gauge percent={active.percent} />
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {active.facts.map((fact) => (
                    <div
                      key={fact.label}
                      className="rounded-xl border border-slate-200/70 bg-slate-50/60 p-3"
                    >
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                        {fact.label}
                      </p>
                      <p className="mt-1 truncate text-sm font-bold text-ink">
                        {fact.value}
                      </p>
                    </div>
                  ))}
                </div>
                <div>
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-bold text-slate-700">
                      History ({frame.history})
                    </h4>
                    <TimeframePicker value={timeframe} onChange={setTimeframe} />
                  </div>
                  <HistoryChart
                    points={chartPoints}
                    accessor={active.accessor}
                    overlay={active.overlay}
                    valueLabel={
                      detail === "cpu" ? "CPU" : detail === "memory" ? "Memory" : "Disk"
                    }
                    hourly={frame.hourly}
                    selected={snapshot?.t}
                    onSelect={setSnapshot}
                  />
                  {chartPoints.length > 1 && (
                    <p className="mt-1 text-[11px] text-slate-400">
                      Hover or use the arrow keys to read a value; click or
                      press Enter for a snapshot of that moment.
                      {coverageStart !== null &&
                        ` History starts ${historyTime(coverageStart, frame.hourly)}: the panel has not sampled for the whole range yet.`}
                    </p>
                  )}
                  {active.overlay && (
                    <p className="mt-1 text-[11px] text-slate-400">
                      <span className="text-amber-600">Dashed line</span>: CPU
                      steal, CPU time the host gave to other
                      virtual machines instead of this one. It stays at 0 on
                      dedicated hardware.
                    </p>
                  )}
                </div>
                {snapshot && (
                  <HistorySnapshot
                    point={snapshot}
                    hourly={frame.hourly}
                    onClose={() => setSnapshot(null)}
                  />
                )}
                {detail === "cpu" && (
                  <div className="rounded-xl border border-slate-200/70 bg-slate-50/60 p-4">
                    <h4 className="text-sm font-bold text-slate-700">
                      CPU steal report
                    </h4>
                    <p className="mt-0.5 text-xs text-slate-500">
                      For your VPS provider: server identity, how steal is
                      measured, a summary, periods above the alert threshold
                      and every sample, in UTC.{" "}
                      {range === "day"
                        ? "Last 24 hours, one row per minute."
                        : "Last 30 days, one row per hour (average and worst minute)."}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {(
                        [
                          ["txt", "Report (.txt)"],
                          ["csv", "Data (.csv)"],
                        ] as const
                      ).map(([format, label]) => (
                        <Button key={format} asChild variant="outline" size="sm">
                          <a
                            href={`/api/server/resources/steal-report?range=${range}&format=${format}`}
                            download
                          >
                            <Download className="h-4 w-4" />
                            {label}
                          </a>
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
                {detail === "disk" ? (
                  <div>
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h4 className="text-sm font-bold text-slate-700">
                          Storage breakdown
                        </h4>
                        <p className="text-xs text-slate-400">
                          Complete filesystem groups, not only website
                          application roots.
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {canReclaimStorage && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={storageBusy || cleanupBusy}
                            onClick={() => setCleanupConfirm(true)}
                          >
                            {cleanupBusy ? (
                              <LoaderCircle className="h-4 w-4 animate-spin" />
                            ) : (
                              <Sparkles className="h-4 w-4" />
                            )}
                            Reclaim build cache
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={storageBusy || cleanupBusy}
                          onClick={() => void loadStorage(true)}
                        >
                          {storageBusy ? (
                            <LoaderCircle className="h-4 w-4 animate-spin" />
                          ) : (
                            <RefreshCw className="h-4 w-4" />
                          )}
                          Analyze again
                        </Button>
                      </div>
                    </div>
                    {storageBusy && !storage ? (
                      <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center">
                        <LoaderCircle className="mx-auto h-5 w-5 animate-spin text-panel-600" />
                        <p className="mt-2 text-sm font-semibold text-slate-600">
                          Analyzing allocated storage…
                        </p>
                        <p className="mt-1 text-xs text-slate-400">
                          Large Docker stores can take a minute or two. Hosted
                          sites continue running normally.
                        </p>
                      </div>
                    ) : storage ? (
                      <div className="space-y-3">
                        {storage.hygiene && (
                          <div
                            className={`rounded-xl border p-3 text-xs ${
                              storage.hygiene.blocked
                                ? "border-red-200 bg-red-50/70 text-red-900"
                                : "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                            }`}
                          >
                            <p className="font-bold">
                              {storage.hygiene.blocked
                                ? "Storage-growing actions are paused"
                                : "Automatic storage protection is active"}
                            </p>
                            <p className="mt-1 leading-5">
                              {storage.hygiene.reason ||
                                "Panelavo checks disk pressure every 15 minutes and removes only disposable rootless Docker cache when usage reaches 75%."}
                            </p>
                            {storage.hygiene.lastCleanupAt ? (
                              <p className="mt-1 opacity-75">
                                Last automatic cleanup{" "}
                                {new Date(
                                  storage.hygiene.lastCleanupAt,
                                ).toLocaleString()}
                                {typeof storage.hygiene.reclaimedBytes ===
                                "number"
                                  ? ` · recovered ${formatBytes(storage.hygiene.reclaimedBytes)}`
                                  : ""}
                              </p>
                            ) : null}
                          </div>
                        )}
                        {lastCleanup && (
                          <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900">
                            <p className="font-bold">
                              Last cleanup recovered{" "}
                              {formatBytes(lastCleanup.reclaimedBytes)}
                            </p>
                            <p className="mt-1 leading-5">{lastCleanup.note}</p>
                            <details className="mt-2">
                              <summary className="cursor-pointer font-semibold">
                                Show per-site results
                              </summary>
                              <div className="mt-2 space-y-1">
                                {lastCleanup.sites.map((site) => (
                                  <p key={site.user}>
                                    <b>{site.user}</b>: {site.reclaimed} ·{" "}
                                    {site.status}
                                  </p>
                                ))}
                              </div>
                            </details>
                          </div>
                        )}
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                          {[
                            ["Allocated", formatBytes(storage.usedBytes)],
                            ["Available", formatBytes(storage.availableBytes)],
                            ["Reserved", formatBytes(storage.reservedBytes)],
                            ["Identified", formatBytes(storage.accountedBytes)],
                          ].map(([label, value]) => (
                            <div
                              key={label}
                              className="rounded-lg bg-slate-50 p-2.5"
                            >
                              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                                {label}
                              </p>
                              <p className="mt-0.5 text-xs font-bold text-slate-700">
                                {value}
                              </p>
                            </div>
                          ))}
                        </div>
                        {storage.reservedBytes > 0 && (
                          <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                            Reserved space is held by the filesystem and is not
                            ordinary file data.
                          </p>
                        )}
                        {storage.groups.map((group) => (
                          <div
                            key={group.id}
                            className="rounded-xl border border-slate-200/70 p-3"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-sm font-semibold text-ink">
                                  {group.label}
                                </p>
                                <p className="mt-0.5 text-xs leading-5 text-slate-400">
                                  {group.description}
                                </p>
                              </div>
                              <span className="shrink-0 text-sm font-bold text-slate-700">
                                {formatBytes(group.bytes)}
                              </span>
                            </div>
                            <Gauge
                              percent={
                                (group.bytes / Math.max(1, storage.usedBytes)) *
                                100
                              }
                              className="mt-2"
                            />
                            {group.details.length > 0 && (
                              <details className="mt-2 border-t border-slate-100 pt-2">
                                <summary className="cursor-pointer text-xs font-semibold text-panel-600">
                                  Show details
                                </summary>
                                <div className="mt-2 space-y-2">
                                  {group.details.map((entry) => (
                                    <div
                                      key={`${group.id}-${entry.label}`}
                                      className="rounded-lg bg-slate-50/80 p-2.5"
                                    >
                                      <div className="flex items-start justify-between gap-3">
                                        <div className="min-w-0">
                                          <p className="break-all text-xs font-semibold text-slate-700">
                                            {entry.label}
                                          </p>
                                          {entry.note && (
                                            <p className="mt-0.5 text-[11px] leading-4 text-slate-400">
                                              {entry.note}
                                            </p>
                                          )}
                                        </div>
                                        <span className="shrink-0 text-xs font-bold text-slate-600">
                                          {formatBytes(entry.bytes)}
                                        </span>
                                      </div>
                                      {entry.metrics &&
                                        entry.metrics.length > 0 && (
                                          <div className="mt-2 grid gap-1 sm:grid-cols-2">
                                            {entry.metrics.map((metric) => (
                                              <p
                                                key={metric.label}
                                                className="rounded bg-white px-2 py-1 text-[10px] text-slate-500"
                                              >
                                                <b className="text-slate-700">
                                                  {metric.label}:
                                                </b>{" "}
                                                {metric.value}
                                                {metric.reclaimable
                                                  ? ` · reclaimable ${metric.reclaimable}`
                                                  : ""}
                                              </p>
                                            ))}
                                          </div>
                                        )}
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                          </div>
                        ))}
                        <p className="text-[11px] leading-5 text-slate-400">
                          Updated{" "}
                          {new Date(storage.generatedAt).toLocaleString()}.{" "}
                          {storage.note}
                        </p>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-dashed border-red-200 bg-red-50/50 px-4 py-5 text-center">
                        <p className="text-sm font-semibold text-red-700">
                          Storage analysis is unavailable.
                        </p>
                        <p className="mt-1 text-xs text-red-600">
                          {storageError}
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <div>
                    <h4 className="mb-2 text-sm font-bold text-slate-700">
                      Top consumers
                    </h4>
                    {detail === "cpu" && (
                      <p className="-mt-1 mb-2 text-xs text-slate-400">
                        Share of one core (100% = one full core). Together the
                        rows add up to about the server total: {Math.round(data.cpu.usedPercent * data.cpu.cores * 10) / 10}%
                        of one core.
                      </p>
                    )}
                    {active.consumers.length ? (
                      <div className="space-y-2">
                        {active.consumers.map((consumer) => (
                          <div
                            key={consumer.name}
                            className="rounded-xl border border-slate-200/70 p-3"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold text-ink">
                                  {consumer.name}
                                </p>
                                <p className="truncate text-xs text-slate-400">
                                  {consumer.note}
                                </p>
                              </div>
                              <span className="shrink-0 text-sm font-bold text-slate-700">
                                {consumer.value}
                              </span>
                            </div>
                            <Gauge
                              percent={consumer.percent}
                              className="mt-2"
                            />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <EmptyState title="No measurable usage right now." />
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
      {cleanupConfirm && (
        <ConfirmDialog
          title="Reclaim unused build cache?"
          message="Panelavo will clean each site's private BuildKit cache while retaining up to 5 GB per site. Running containers, images, volumes, databases, backups, and application files will not be removed. Future builds may need to download or rebuild discarded layers."
          confirmText="Reclaim cache"
          variant="default"
          onCancel={() => setCleanupConfirm(false)}
          onConfirm={() => {
            setCleanupConfirm(false);
            void reclaimStorage();
          }}
        />
      )}
    </div>
  );
}
