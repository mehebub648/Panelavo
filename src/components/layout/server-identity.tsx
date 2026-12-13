import Link from "next/link";
import { Server } from "lucide-react";

export type ServerIdentity = {
  nickname: string;
  ip: string;
  address: string;
};

/** Sidebar block that says which server this panel belongs to. */
export function ServerIdentityCard({
  server,
  canEdit,
}: {
  server: ServerIdentity;
  canEdit: boolean;
}) {
  return (
    <section
      aria-label="Current server"
      className="mx-3 mt-4 rounded-xl border border-panel-100 bg-panel-50/60 p-3 text-xs"
    >
      <p className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-panel-700">
        <Server className="h-3.5 w-3.5" aria-hidden="true" /> Current server
      </p>
      <dl className="mt-2 space-y-1.5">
        <div>
          <dt className="text-slate-500">Server nickname</dt>
          <dd className="truncate text-sm font-bold text-ink">
            {server.nickname ||
              (canEdit ? (
                <Link
                  href="/settings#server-identity"
                  className="font-semibold text-panel-700 hover:underline"
                >
                  Set a nickname
                </Link>
              ) : (
                <span className="font-medium text-slate-400">Not set</span>
              ))}
          </dd>
        </div>
        <div>
          <dt className="text-slate-500">Server IP</dt>
          <dd className="font-mono text-slate-800">{server.ip || "Unknown"}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Server address</dt>
          <dd className="break-all font-mono text-slate-800">
            {server.address || "Unknown"}
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** Compact header reminder of the current server, for wide screens. */
export function ServerIdentityChip({ server }: { server: ServerIdentity }) {
  return (
    <span
      className="hidden max-w-xs items-center gap-2 truncate rounded-xl border border-panel-100 bg-panel-50/60 px-3 py-1.5 text-xs xl:flex"
      title={[server.nickname, server.ip, server.address]
        .filter(Boolean)
        .join(" · ")}
    >
      <Server
        className="h-3.5 w-3.5 shrink-0 text-panel-600"
        aria-hidden="true"
      />
      <span className="truncate font-semibold text-ink">
        {server.nickname || server.address}
      </span>
      <span className="font-mono text-slate-500">{server.ip}</span>
    </span>
  );
}
