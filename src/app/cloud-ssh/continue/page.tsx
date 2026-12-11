import Link from "next/link";
import { notFound } from "next/navigation";

export default async function CloudSshContinue({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; token?: string }>;
}) {
  const { id, token } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(token ?? ""))
    notFound();
  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center px-6 py-16">
      <section className="w-full rounded-2xl border bg-white p-8 shadow-sm">
        <p className="text-sm font-medium text-panel-700">Panelavo Cloud SSH</p>
        <h1 className="mt-2 text-2xl font-semibold text-slate-950">Review access on this server</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          Continue with your local server account to review the website and key fingerprints. No SSH access is granted until you approve the next screen.
        </p>
        <Link
          href={`/cloud-ssh/approve?${new URLSearchParams({ id: id!, token: token! })}`}
          className="mt-6 inline-flex rounded-lg bg-panel-700 px-4 py-2.5 text-sm font-semibold text-white"
        >
          Continue to approval
        </Link>
      </section>
    </main>
  );
}
