import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import type { ResourceHistoryPoint } from "@/types/cloudpanel";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import {
  getHourlyResourceHistory,
  getResourceHistory,
} from "@/server/system/resource-history";
import { getServerResourceSnapshot } from "@/server/system/resource-snapshot";
import { nameResourceWebsites } from "@/server/system/resource-websites";
import { fail, ok } from "@/server/http";

// A poll names the newest points it already has (`since`, `hourlySince`) and
// receives only newer ones, instead of the full 24-hour and 30-day history.
function after(points: ResourceHistoryPoint[], value: string | null) {
  const t = Number(value);
  return Number.isFinite(t) && t > 0
    ? points.filter((point) => point.t > t)
    : points;
}

async function handleGET(request: NextRequest) {
  try {
    const session = await requireUser();
    if (!["super-admin", "manager"].includes(session.user.panelRole ?? ""))
      throw new AppError(
        "FORBIDDEN",
        "Server resources are available to administrators only.",
        403,
      );
    const [resources, history, hourly] = await Promise.all([
      getServerResourceSnapshot(session.record.cloudPanel),
      getResourceHistory(),
      getHourlyResourceHistory(),
    ]);
    const params = request.nextUrl.searchParams;
    const delta = params.has("since") || params.has("hourlySince");
    return ok({
      // Named per request, so a label or domain change shows on the next poll.
      resources: await nameResourceWebsites(resources),
      history: after(history, params.get("since")),
      hourly: after(hourly, params.get("hourlySince")),
      delta,
    });
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
