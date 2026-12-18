import Link from "next/link";
import { z } from "zod";
import { Brand } from "@/components/brand";

export default async function PanelavoLoginResult({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string; connection?: string }>;
}) {
  const { reason, connection } = await searchParams;
  const connectionId = z.string().uuid().safeParse(connection);
  let title = "Panelavo login did not complete";
  let description =
    "The request was cancelled, expired, or could not be verified. You can retry or use your local server account.";
  let action = "Try Panelavo again";
  let href = "/api/auth/panelavo/start";
  if (reason === "unlinked") {
    title = "Link Panelavo again";
    description =
      "The link between your Panelavo account and this server was removed here. Sign in with your local server account, open My profile, and link Panelavo again.";
    action = "Sign in locally to link";
    href = "/login?returnTo=/profile";
  } else if (reason === "reconnect") {
    title = "Reconnect this server in Panelavo Cloud";
    description =
      "Open Panelavo Cloud, reconnect this server, and approve access on the server. Then try Open manager again.";
    action = "Open Panelavo Cloud";
    href = connectionId.success
      ? `https://panelavo.cloud/servers/${connectionId.data}`
      : "https://panelavo.cloud/servers";
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
      <section className="w-full max-w-lg rounded-2xl border bg-white p-8 shadow-sm">
        <Brand />
        <h1 className="mt-8 text-2xl font-bold text-slate-950">
          {title}
        </h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          {description}
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href={href}
            className="rounded-lg bg-panel-700 px-4 py-2.5 text-sm font-semibold text-white"
          >
            {action}
          </Link>
          <Link
            href="/login"
            className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700"
          >
            Use local login
          </Link>
        </div>
      </section>
    </main>
  );
}
