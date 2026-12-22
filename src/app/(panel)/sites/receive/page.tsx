import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ReceiveSites } from "@/components/sites/receive-sites";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { listIncomingMoves } from "@/server/moves/service";

export const metadata: Metadata = { title: "Receive a website" };

export default async function ReceiveSitePage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  if (session.user.panelRole !== "super-admin") notFound();
  return (
    <ReceiveSites
      initialMoves={await listIncomingMoves(panelActorFromSession(session))}
    />
  );
}
