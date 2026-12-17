import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { getMonitoringSettings } from "@/server/monitoring/store";
import {
  getHourlyResourceHistory,
  getResourceHistory,
} from "@/server/system/resource-history";
import {
  buildStealReport,
  stealReportFilename,
  stealReportServer,
} from "@/server/system/steal-report";
import { fail } from "@/server/http";

// Downloads the CPU steal report for a VPS provider: `range=day` (one row per
// minute, 24 hours) or `month` (hourly, 30 days); `format=txt` (readable
// report) or `csv` (the same rows as data).
async function handleGET(request: NextRequest) {
  try {
    const session = await requireUser();
    if (!["super-admin", "manager"].includes(session.user.panelRole ?? ""))
      throw new AppError(
        "FORBIDDEN",
        "Server resources are available to administrators only.",
        403,
      );
    const params = request.nextUrl.searchParams;
    const range = params.get("range") === "month" ? "month" : "day";
    const format = params.get("format") === "csv" ? "csv" : "txt";
    const [points, server, settings] = await Promise.all([
      range === "day" ? getResourceHistory() : getHourlyResourceHistory(),
      stealReportServer(),
      getMonitoringSettings(),
    ]);
    const now = Date.now();
    const report = buildStealReport({
      points,
      range,
      server,
      threshold: settings.resources.steal,
      now,
    });
    return new Response(format === "csv" ? report.csv : report.text, {
      headers: {
        "content-type":
          format === "csv" ? "text/csv; charset=utf-8" : "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${stealReportFilename(server.hostname, range, now, format)}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
