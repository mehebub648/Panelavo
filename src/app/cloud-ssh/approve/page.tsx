import { panelActorFromSession } from "@/server/auth/site-access";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { getCloudSshApproval } from "@/server/cloud-ssh";
import { AppError } from "@/server/cloudpanel/errors";

function ExpiredApproval() {
  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center px-6 py-16">
      <section className="w-full rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <p className="text-sm font-semibold uppercase tracking-wide text-indigo-600">Panelavo Cloud SSH</p>
        <h1 className="mt-2 text-2xl font-semibold text-slate-950">SSH approval expired</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          This approval link is no longer valid. Return to Panelavo Cloud and request a fresh approval. No SSH access was granted.
        </p>
        <a
          href="https://panelavo.cloud/dashboard"
          className="mt-6 inline-flex rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500"
        >
          Return to My servers
        </a>
      </section>
    </main>
  );
}

export default async function CloudSshApprovalPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; token?: string; done?: string; expired?: string }>;
}) {
  const query = await searchParams;
  if (query.expired) return <ExpiredApproval />;
  if (query.done)
    return (
      <main className="mx-auto flex min-h-screen max-w-xl items-center px-6 py-16">
        <section className="w-full rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
          <p className="text-sm font-semibold uppercase tracking-wide text-indigo-600">Panelavo Cloud SSH</p>
          <h1 className="mt-2 text-2xl font-semibold text-slate-950">
            {query.done === "approved" ? "SSH access approved" : "SSH access denied"}
          </h1>
          <p className="mt-3 text-sm leading-6 text-slate-600">
            {query.done === "approved"
              ? "Panelavo Cloud can now request short-lived, one-use commands for the approved website. Current website permissions are checked again before every command."
              : "No SSH key was authorized."}
          </p>
        </section>
      </main>
    );

  const session = await requireUserOrRedirect();
  const id = query.id ?? "";
  const token = query.token ?? "";
  let approval: Awaited<ReturnType<typeof getCloudSshApproval>>;
  try {
    approval = await getCloudSshApproval(panelActorFromSession(session), id, token);
  } catch (error) {
    if (error instanceof AppError && error.status >= 400 && error.status < 500)
      return <ExpiredApproval />;
    throw error;
  }
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl items-center px-6 py-16">
      <section className="w-full rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <p className="text-sm font-semibold uppercase tracking-wide text-indigo-600">Separate SSH authorization</p>
        <h1 className="mt-2 text-2xl font-semibold text-slate-950">Allow command access for {approval.domain}?</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          This grants {approval.cloudUsername} in Panelavo Cloud command-only SSH access through the website Unix user. It does not grant root access, an interactive shell, or forwarding. Commands keep the same Unix-account permissions as Panelavo&apos;s website terminal.
        </p>
        <dl className="mt-6 grid gap-4 rounded-xl bg-slate-50 p-5 text-sm sm:grid-cols-2">
          <div><dt className="text-slate-500">Website</dt><dd className="mt-1 font-medium text-slate-950">{approval.domain}</dd></div>
          <div><dt className="text-slate-500">Unix user</dt><dd className="mt-1 font-mono text-slate-950">{approval.unixUser}</dd></div>
          <div className="sm:col-span-2"><dt className="text-slate-500">Cloud key fingerprint</dt><dd className="mt-1 break-all font-mono text-slate-950">{approval.publicKeyFingerprint}</dd></div>
          <div className="sm:col-span-2"><dt className="text-slate-500">Server host-key fingerprint</dt><dd className="mt-1 break-all font-mono text-slate-950">{approval.hostKeyFingerprint}</dd></div>
        </dl>
        <p className="mt-5 text-sm leading-6 text-slate-600">
          Panelavo checks this account&apos;s live website assignment and write permission before every one-use command. You can revoke the authorization later from Panelavo Cloud.
        </p>
        <form action="/cloud-ssh/approve/action" method="post" className="mt-7 flex flex-wrap gap-3">
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="token" value={token} />
          <button name="decision" value="approve" className="rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500">Approve SSH access</button>
          <button name="decision" value="deny" className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50">Deny</button>
        </form>
      </section>
    </main>
  );
}
