import { withRequestScope } from "@/server/request-scope";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { getHourlyResourceHistory, getResourceHistory } from "@/server/system/resource-history";
import { getServerResourceSnapshot } from "@/server/system/resource-snapshot";
import { fail, ok } from "@/server/http";

async function handleGET() {
  try {
    const session = await requireUser();
    if (!["super-admin", "manager"].includes(session.user.panelRole ?? ""))
      throw new AppError("FORBIDDEN", "Server resources are available to administrators only.", 403);
    const [resources, history, hourly] = await Promise.all([
      getServerResourceSnapshot(session.record.cloudPanel),
      getResourceHistory(),
      getHourlyResourceHistory(),
    ]);
    return ok({ resources, history, hourly });
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
