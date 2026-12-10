import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { fail, ok } from "@/server/http";
import { assertWriteRequest, rateLimit } from "@/server/security/request";
import { audit } from "@/server/security/log";
import { manageDeploymentTokens } from "@/server/deploy/deployments";

async function handleGET(
  _request: NextRequest,
  { params }: { params: Promise<{ domain: string }> },
) {
  try {
    const domain = decodeURIComponent((await params).domain);
    const actor = panelActorFromSession(await requireUser());
    return ok(await manageDeploymentTokens(actor, domain));
  } catch (error) {
    return fail(error);
  }
}
async function handlePOST(
  request: NextRequest,
  { params }: { params: Promise<{ domain: string }> },
) {
  try {
    assertWriteRequest(request);
    const domain = decodeURIComponent((await params).domain);
    const actor = panelActorFromSession(await requireUser());
    rateLimit(`deployment:${actor.user.id}`, 30, 60_000);
    const result = await manageDeploymentTokens(
      actor,
      domain,
      await request.json(),
    );
    await audit("site.deployment-tokens.updated", "success", {
      actor: actor.user,
      target: { type: "site", id: domain },
    });
    return ok(result);
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
export const POST = withRequestScope(handlePOST);
