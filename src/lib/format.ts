const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Formats a byte count with binary units ("1.5 MB"); `empty` is shown for 0. */
export function formatBytes(bytes: number, empty = "0 B") {
  if (!bytes || !Number.isFinite(bytes)) return empty;
  const index =
    bytes < 1
      ? 0
      : Math.min(
          Math.floor(Math.log(bytes) / Math.log(1024)),
          BYTE_UNITS.length - 1,
        );
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${BYTE_UNITS[index]}`;
}

/** Formats an uptime in seconds as "45s", "12m", "3h 5m" or "2d 4h". */
export function formatUptime(seconds: number) {
  if (!seconds || seconds < 0 || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400)
    return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`;
  return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3_600)}h`;
}
