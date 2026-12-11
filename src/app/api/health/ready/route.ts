import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";
import { getReadiness } from "@/server/health/readiness";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handleGET() {
  const result = await getReadiness();
  return NextResponse.json(
    {
      status: result.ready ? "ready" : "not_ready",
      checks: result.checks,
    },
    {
      status: result.ready ? 200 : 503,
      headers: { "cache-control": "no-store" },
    },
  );
}

export const GET = withRequestScope(handleGET);
