import { uptime as osUptime } from "node:os";
import { getPanelUptime, type PanelUptime } from "./panel-uptime";

// The public status page served on status.<IPv4>.sslip.io (see
// scripts/status-site.nginx.conf). It shows only that the server answers,
// how long it has been up, and the panel's own uptime record: no names,
// websites, versions or resource figures.

export type ServerStatus = {
  status: "online";
  checkedAt: string;
  serverUptimeSeconds: number;
  panel: PanelUptime;
};

export async function getServerStatus(now = Date.now()): Promise<ServerStatus> {
  return {
    status: "online",
    checkedAt: new Date(now).toISOString(),
    serverUptimeSeconds: Math.floor(osUptime()),
    panel: await getPanelUptime(now),
  };
}

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

export function formatDuration(seconds: number) {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const percent = (value: number | null) =>
  value === null ? "—" : `${value.toFixed(value === 100 ? 0 : 2)}%`;
const time = (ms: number) =>
  new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

export function renderStatusPage(status: ServerStatus, host: string | null) {
  const { panel } = status;
  const outages = panel.outages.slice(0, 5);
  const rows: [string, string][] = [
    ["Server", host || "this server"],
    ["Server up for", formatDuration(status.serverUptimeSeconds)],
    ["Panel uptime 24 h", percent(panel.percent.day)],
    ["Panel uptime 7 days", percent(panel.percent.week)],
    ["Panel uptime 30 days", percent(panel.percent.month)],
    ["Recorded since", panel.recordedSince ? time(panel.recordedSince) : "—"],
    ["Checked", time(Date.parse(status.checkedAt))],
  ];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet, noimageindex">
<meta http-equiv="refresh" content="60">
<title>Server status</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { min-height: 100vh; display: grid; place-items: center; background: #0f1113; color: #e8eaed;
         font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; padding: 1.5rem; }
  .card { width: min(30rem, 100%); border: 1px solid #2a2e33; border-radius: 12px; padding: 2rem; background: #15181b; }
  .status { display: flex; align-items: center; gap: .75rem; font-size: 1.6rem; font-weight: 700; }
  .dot { width: .85rem; height: .85rem; border-radius: 50%; background: #22c55e; }
  dl { margin-top: 1.5rem; display: grid; grid-template-columns: auto 1fr; gap: .6rem 1.25rem; font-size: .9rem; }
  dt { color: #8b939c; }
  dd { word-break: break-all; }
  h2 { margin-top: 1.5rem; font-size: .9rem; color: #8b939c; font-weight: 400; }
  ul { margin-top: .5rem; padding-left: 1.1rem; font-size: .85rem; line-height: 1.6; }
</style>
</head>
<body>
  <main class="card">
    <p class="status"><span class="dot" aria-hidden="true"></span>Online</p>
    <dl>${rows.map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join("")}</dl>
    ${outages.length ? `<h2>Latest panel downtime</h2><ul>${outages.map((item) => `<li>${escape(time(item.from))} for ${escape(formatDuration(Math.round((item.to - item.from) / 1000)))}</li>`).join("")}</ul>` : ""}
  </main>
</body>
</html>`;
}
