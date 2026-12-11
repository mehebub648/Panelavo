import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUserOrRedirect } from "@/server/auth/require-user";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Switch server" };

export default async function SwitchServerPage() {
  await requireUserOrRedirect({ allowDuringUpdate: true });
  redirect("/sites?switchServer=1");
}
