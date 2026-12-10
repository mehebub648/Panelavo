import { panelActorFromSession } from "@/server/auth/site-access";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { getAccountSshApproval } from "@/server/account-ssh";
import { AppError } from "@/server/cloudpanel/errors";

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-screen max-w-xl items-center px-6 py-16"><section className="w-full rounded-2xl border border-slate-200 bg-white p-8 shadow-sm"><p className="text-sm font-semibold uppercase tracking-wide text-red-600">Unix account SSH</p><h1 className="mt-2 text-2xl font-semibold text-slate-950">{title}</h1><div className="mt-3 text-sm leading-6 text-slate-600">{children}</div></section></main>;
}
export default async function AccountSshApprovalPage({ searchParams }: { searchParams: Promise<{ id?: string; token?: string; done?: string; expired?: string }> }) {
  const query = await searchParams;
  if (query.expired) return <Message title="SSH approval expired">Return to Panelavo Cloud and request a fresh approval. No key was installed.</Message>;
  if (query.done) return <Message title={query.done === "approved" ? "SSH access approved" : "SSH access denied"}>{query.done === "approved" ? "The forced key is active for the approved Unix account. Live authorization is checked before every command." : "No SSH access was granted."}</Message>;
  const session = await requireUserOrRedirect();
  const id = query.id ?? "", token = query.token ?? "";
  let approval: Awaited<ReturnType<typeof getAccountSshApproval>>;
  try { approval = await getAccountSshApproval(panelActorFromSession(session), id, token); }
  catch (error) { if (error instanceof AppError && error.status >= 400 && error.status < 500) return <Message title="SSH approval expired">This request is invalid, expired, or no longer belongs to the active Super Admin.</Message>; throw error; }
  return <main className="mx-auto flex min-h-screen max-w-2xl items-center px-6 py-16"><section className="w-full rounded-2xl border border-red-200 bg-white p-8 shadow-sm">
    <p className="text-sm font-semibold uppercase tracking-wide text-red-600">Separate privileged authorization</p>
    <h1 className="mt-2 text-2xl font-semibold text-slate-950">Authorize commands as {approval.unixUser}?</h1>
    <p className="mt-3 text-sm leading-6 text-slate-700">Panelavo Cloud account <strong>{approval.cloudUsername}</strong> will be able to request arbitrary commands with every permission this Unix account already has. The forced key cannot open an unrestricted SSH login, but approved commands can still change or delete anything this account can access.</p>
    {approval.isRoot && <div className="mt-5 rounded-xl border border-red-300 bg-red-50 p-4 text-sm font-semibold leading-6 text-red-900">This is UID 0 root access. Commands can bypass Panelavo website permissions, tool blocks, confirmations, and operating-system protections.</div>}
    <dl className="mt-6 grid gap-4 rounded-xl bg-slate-50 p-5 text-sm sm:grid-cols-2"><div><dt className="text-slate-500">Unix account</dt><dd className="mt-1 font-mono">{approval.unixUser} (UID {approval.uid})</dd></div><div><dt className="text-slate-500">Cloud key</dt><dd className="mt-1 break-all font-mono">{approval.publicKeyFingerprint}</dd></div><div className="sm:col-span-2"><dt className="text-slate-500">Server host key</dt><dd className="mt-1 break-all font-mono">{approval.hostKeyFingerprint}</dd></div></dl>
    <form action="/account-ssh/approve/action" method="post" className="mt-7 space-y-4"><input type="hidden" name="id" value={id}/><input type="hidden" name="token" value={token}/><div className="rounded-xl border border-slate-200 p-4"><p className="mb-3 text-sm font-semibold text-slate-900">Confirm with this server&apos;s local account</p><label className="block text-sm text-slate-700">Current password<input name="currentPassword" type="password" autoComplete="current-password" required className="mt-2 w-full rounded-lg border border-slate-300 px-3 py-2"/></label><label className="mt-3 block text-sm text-slate-700">Current MFA code<input name="twoFactorCode" inputMode="numeric" autoComplete="one-time-code" required pattern="[0-9]{6}" className="mt-2 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"/></label><p className="mt-3 text-xs leading-5 text-slate-500">Cloud sign-in alone cannot approve SSH. This local Super Admin must have MFA enabled.</p></div>{approval.isRoot && <label className="block text-sm text-slate-700">Type <strong>AUTHORIZE UNRESTRICTED ROOT COMMANDS</strong><input name="rootConfirmation" autoComplete="off" className="mt-2 w-full rounded-lg border border-red-300 px-3 py-2 font-mono"/></label>}<div className="flex gap-3"><button name="decision" value="approve" className="rounded-lg bg-red-700 px-4 py-2.5 text-sm font-semibold text-white">Approve SSH access</button><button formNoValidate name="decision" value="deny" className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700">Deny</button></div></form>
  </section></main>;
}
