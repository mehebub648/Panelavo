import Link from "next/link";
import { MapPin, Pencil, Server } from "lucide-react";

export type ServerIdentity = {
  nickname: string;
  ip: string;
  /** Where the server physically is, or "" when unknown. */
  location: string;
  /** True when the location is Panelavo Cloud's IP-based estimate. */
  locationEstimated?: boolean;
};

/**
 * Compact sidebar block that says which server this panel belongs to. The
 * sidebar is also the mobile menu, so this one block serves both layouts.
 */
export function ServerIdentityCard({
  server,
  canEdit,
}: {
  server: ServerIdentity;
  canEdit: boolean;
}) {
  const estimate = "Estimated from the server's IP address";
  return (
    <section
      aria-label="Current server"
      className="mx-3 mt-3 flex items-start gap-2.5 rounded-xl border border-panel-100 bg-panel-50/60 px-3 py-2.5"
    >
      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white text-panel-700 ring-1 ring-panel-100">
        <Server className="h-4 w-4" aria-hidden="true" />
      </span>
      <dl className="min-w-0 flex-1 text-xs leading-snug">
        <dt className="sr-only">Server nickname</dt>
        <dd className="flex min-w-0 items-center gap-1">
          {server.nickname ? (
            <span
              className="truncate text-sm font-bold text-ink"
              title={server.nickname}
            >
              {server.nickname}
            </span>
          ) : canEdit ? (
            <Link
              href="/settings#server-identity"
              className="truncate text-sm font-semibold text-panel-700 hover:underline"
            >
              Set a nickname
            </Link>
          ) : (
            <span className="truncate text-sm font-medium text-slate-400">
              Unnamed server
            </span>
          )}
          {canEdit && server.nickname ? (
            <Link
              href="/settings#server-identity"
              aria-label="Edit server identity"
              title="Edit server identity"
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-slate-400 hover:bg-white hover:text-panel-700"
            >
              <Pencil className="h-3 w-3" aria-hidden="true" />
            </Link>
          ) : null}
        </dd>
        <dt className="sr-only">Server IP</dt>
        <dd className="mt-0.5 font-mono text-slate-700">
          {server.ip || "IP unknown"}
        </dd>
        {server.location ? (
          <>
            <dt className="sr-only">Location</dt>
            <dd
              className="mt-0.5 flex items-start gap-1 text-slate-500"
              title={server.locationEstimated ? estimate : undefined}
            >
              <MapPin
                className="mt-px h-3 w-3 shrink-0 text-slate-400"
                aria-hidden="true"
              />
              <span className="min-w-0">
                {server.location}
                {server.locationEstimated ? (
                  <span className="sr-only"> (estimated from its IP address)</span>
                ) : null}
              </span>
            </dd>
          </>
        ) : null}
      </dl>
    </section>
  );
}
