import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { claimAccountSshCommand } from "@/server/account-ssh";
import { fail, ok } from "@/server/http";

function directLoopback(request: NextRequest) {
  const host = request.headers.get("host")?.toLowerCase();
  const forwardedHost = request.headers.get("x-forwarded-host")?.toLowerCase();
  const forwardedFor = request.headers.get("x-forwarded-for")?.trim().toLowerCase();
  const allowed = new Set(["127.0.0.1:10443", "localhost:10443", "[::1]:10443"]);
  return Boolean(host && allowed.has(host)) && (!forwardedHost || forwardedHost === host) && (!forwardedFor || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(forwardedFor));
}
async function handlePOST(request: NextRequest) {
  try {
    if (!directLoopback(request)) return Response.json({ error: "not_found" }, { status: 404 });
    const input = await request.json() as Record<string, unknown>;
    if (Object.keys(input).sort().join(",") !== "authorizationId,nonce,targetUid,targetUnixUser" || typeof input.authorizationId !== "string" || typeof input.nonce !== "string" || typeof input.targetUnixUser !== "string" || !Number.isSafeInteger(input.targetUid)) return Response.json({ error: "invalid_request" }, { status: 400 });
    return ok(await claimAccountSshCommand({ authorizationId: input.authorizationId, nonce: input.nonce, targetUnixUser: input.targetUnixUser, targetUid: input.targetUid as number }));
  } catch (error) { return fail(error); }
}

export const POST = withRequestScope(handlePOST);
