import { NextResponse, type NextRequest } from "next/server";
import { redeemCloudPasswordReset } from "@/server/cloud/password-reset";
import { withRequestScope } from "@/server/request-scope";
import { clientKey, rateLimit } from "@/server/security/request";

export const dynamic = "force-dynamic";

// Called by Panelavo Cloud (server to server, no session) to check a password
// reset code that this server's root or panel user created. It answers only
// yes or no and uses the code up; it never reveals accounts or settings.
async function handlePOST(request: NextRequest) {
  try {
    rateLimit(`cloud-password-reset:${clientKey(request)}`, 10, 15 * 60_000);
  } catch {
    return NextResponse.json({ ok: false }, { status: 429 });
  }
  const body = (await request.json().catch(() => null)) as {
    username?: unknown;
    code?: unknown;
  } | null;
  const ok = await redeemCloudPasswordReset(body?.username, body?.code);
  return NextResponse.json({ ok }, { status: ok ? 200 : 400 });
}

export const POST = withRequestScope(handlePOST);
