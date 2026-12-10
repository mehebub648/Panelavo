import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { executeCloudSshCommand } from "@/server/cloud-ssh";
import { fail, ok } from "@/server/http";

function directLoopbackRequest(request: NextRequest) {
  const host = request.headers.get("host")?.toLowerCase();
  const forwardedHost = request.headers.get("x-forwarded-host")?.toLowerCase();
  const forwardedFor = request.headers.get("x-forwarded-for")?.trim().toLowerCase();
  const loopbackHosts = new Set([
    "127.0.0.1:10443",
    "localhost:10443",
    "[::1]:10443",
  ]);
  return (
    Boolean(host && loopbackHosts.has(host)) &&
    (!forwardedHost || forwardedHost === host) &&
    (!forwardedFor ||
      forwardedFor === "127.0.0.1" ||
      forwardedFor === "::1" ||
      forwardedFor === "::ffff:127.0.0.1")
  );
}

async function handlePOST(request: NextRequest) {
  try {
    if (!directLoopbackRequest(request))
      return Response.json({ error: "not_found" }, { status: 404 });
    const input = (await request.json()) as Record<string, unknown>;
    if (
      Object.keys(input).sort().join(",") !== "authorizationId,nonce,transportUser" ||
      typeof input.authorizationId !== "string" ||
      typeof input.nonce !== "string" ||
      typeof input.transportUser !== "string"
    )
      return Response.json({ error: "invalid_request" }, { status: 400 });
    return ok(
      await executeCloudSshCommand({
        authorizationId: input.authorizationId,
        nonce: input.nonce,
        transportUser: input.transportUser,
      }),
    );
  } catch (error) {
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
