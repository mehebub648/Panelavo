import { cookies } from "next/headers";
import { CLOUD_INTERFACE_CONTEXT_COOKIE } from "@/lib/cloud-interface-cookie";
import { createCloudInterfaceApprovalToken } from "@/server/cloud-interface/approval";
import { resolveCloudInterfaceContextForApproval } from "@/server/cloud-interface/context";

export default async function CloudInterfaceApprovalPage({
  searchParams,
}: {
  searchParams: Promise<{ denied?: string }>;
}) {
  const query = await searchParams;
  const jar = await cookies();
  const context = await resolveCloudInterfaceContextForApproval(
    jar.get(CLOUD_INTERFACE_CONTEXT_COOKIE)?.value,
  );

  if (!context)
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <section className="w-full max-w-xl rounded-2xl border bg-white p-8 shadow-sm">
          <h1 className="text-2xl font-semibold text-slate-950">
            {query.denied ? "Cloud display cancelled" : "Launch unavailable"}
          </h1>
          <p className="mt-3 text-sm leading-6 text-slate-600">
            {query.denied
              ? "This server was not opened in Panelavo Cloud. You can close this view."
              : "This launch link is invalid, expired, or no longer connected to Panelavo Cloud."}
          </p>
        </section>
      </main>
    );

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
      <section className="w-full max-w-xl rounded-2xl border bg-white p-8 shadow-sm">
        <p className="text-sm font-medium text-emerald-700">Panelavo Cloud</p>
        <h1 className="mt-2 text-2xl font-semibold text-slate-950">
          Allow Panelavo Cloud to display this full panel as {context.username}?
        </h1>
        <p className="mt-4 text-sm leading-6 text-slate-600">
          This includes every feature that this local account can use. Panelavo
          Cloud can present this interface, but cannot read its password or
          session. Sign-in and MFA happen directly on this server.
        </p>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          You can revoke access from AI access by disconnecting Panelavo Cloud.
        </p>
        <form
          action="/cloud-interface/approve/action"
          method="post"
          className="mt-7 flex flex-wrap gap-3"
        >
          <input
            type="hidden"
            name="csrfToken"
            value={createCloudInterfaceApprovalToken(context)}
          />
          <button
            type="submit"
            name="decision"
            value="approve"
            className="rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-800"
          >
            Allow and continue
          </button>
          <button
            type="submit"
            name="decision"
            value="deny"
            className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-100"
          >
            Cancel
          </button>
        </form>
      </section>
    </main>
  );
}
