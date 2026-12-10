import type { Metadata } from "next";
import Link from "next/link";
import { ShieldX } from "lucide-react";
import { CreateSiteForm } from "@/components/sites/create-site-form";
import { Button } from "@/components/ui/button";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { getSystemStatus } from "@/server/network/system-status";

export const metadata: Metadata = { title: "Add website" };
export default async function AddSitePage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  if (!session.user.canCreateSites)
    return (
      <div className="mx-auto grid min-h-[450px] max-w-3xl place-items-center rounded-2xl border border-slate-200 bg-white p-10 text-center shadow-card">
        <div>
          <span className="mx-auto grid h-16 w-16 place-items-center rounded-2xl bg-amber-50 text-amber-600">
            <ShieldX className="h-7 w-7" />
          </span>
          <h2 className="mt-5 text-xl font-bold">Permission required</h2>
          <p className="mt-2 text-sm text-slate-500">
            Your account role does not allow website creation.
          </p>
          <Button asChild variant="outline" className="mt-6">
            <Link href="/sites">Back to websites</Link>
          </Button>
        </div>
      </div>
    );
  const status = await getSystemStatus();
  if (!status.ready)
    return (
      <div
        role="status"
        className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-amber-900"
      >
        <h2 className="text-xl font-semibold">
          Check generated website addresses
        </h2>
        <p className="mt-2">{status.reason}</p>
        <p className="mt-2">
          Existing websites can still be managed. Resolve the address problem
          before creating another website.
        </p>
        <Link
          href="/setup?reconfigure=1"
          className="mt-4 inline-block font-semibold underline"
        >
          Check address setup
        </Link>
      </div>
    );
  return <CreateSiteForm />;
}
