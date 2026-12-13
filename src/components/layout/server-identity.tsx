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

const editHref = "/settings#server-identity";

/**
 * Header block that says which server this panel belongs to. Phones show the
 * nickname and IP; the location joins them from medium widths.
 */
export function ServerIdentityBar({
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
      className="flex min-w-0 items-center gap-3"
    >
      <span className="hidden h-10 w-10 shrink-0 place-items-center rounded-xl bg-panel-50 text-panel-700 ring-1 ring-panel-100 sm:grid">
        <Server className="h-[18px] w-[18px]" aria-hidden="true" />
      </span>
      <div className="min-w-0 leading-tight">
        <p className="flex min-w-0 items-center gap-1">
          <span className="sr-only">Server nickname: </span>
          {server.nickname ? (
            <span
              className="truncate text-sm font-bold text-ink sm:text-base"
              title={server.nickname}
            >
              {server.nickname}
            </span>
          ) : canEdit ? (
            <Link
              href={editHref}
              className="truncate text-sm font-semibold text-panel-700 hover:underline sm:text-base"
            >
              Set a nickname
            </Link>
          ) : (
            <span className="truncate text-sm font-semibold text-slate-400 sm:text-base">
              Unnamed server
            </span>
          )}
          {canEdit && server.nickname ? (
            <Link
              href={editHref}
              aria-label="Edit server identity"
              title="Edit server identity"
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-panel-700"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          ) : null}
        </p>
        <p className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-slate-500">
          <span className="shrink-0 font-mono text-slate-700">
            <span className="sr-only">Server IP: </span>
            {server.ip || "IP unknown"}
          </span>
          {server.location ? (
            <span
              className="hidden min-w-0 items-center gap-1 md:flex"
              title={server.locationEstimated ? estimate : undefined}
            >
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <MapPin
                className="h-3 w-3 shrink-0 text-slate-400"
                aria-hidden="true"
              />
              <span className="truncate">
                <span className="sr-only">Location: </span>
                {server.location}
                {server.locationEstimated ? (
                  <span className="sr-only">
                    {" "}
                    (estimated from its IP address)
                  </span>
                ) : null}
              </span>
            </span>
          ) : null}
        </p>
      </div>
    </section>
  );
}
