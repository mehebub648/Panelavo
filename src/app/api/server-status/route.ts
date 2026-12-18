import { NextResponse, type NextRequest } from "next/server";
import {
  getServerStatus,
  renderStatusPage,
} from "@/server/monitoring/status-page";
import { withRequestScope } from "@/server/request-scope";

export const dynamic = "force-dynamic";

const STATUS_HOST = /^status\.(?:\d{1,3}\.){3}\d{1,3}\.sslip\.io$/;

// Public status page for status.<IPv4>.sslip.io; ?format=json for monitors.
async function handleGET(request: NextRequest) {
  const status = await getServerStatus();
  if (request.nextUrl.searchParams.get("format") === "json")
    return NextResponse.json(status, { headers: { "cache-control": "no-store" } });
  const host = request.headers.get("host")?.split(":")[0]?.toLowerCase() ?? "";
  return new NextResponse(
    renderStatusPage(status, STATUS_HOST.test(host) ? host : null),
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

export const GET = withRequestScope(handleGET);
