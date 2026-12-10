import { withRequestScope } from "@/server/request-scope";
import { getSession } from "@/server/auth/session";
import { fail, ok } from "@/server/http";

async function handleGET() {
  try {
    const session = await getSession({ allowPending: true });
    return ok({
      authenticated: Boolean(session?.record.user),
      twoFactorPending: Boolean(session?.record.twoFactorPending),
      user: session?.record.user,
    });
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
