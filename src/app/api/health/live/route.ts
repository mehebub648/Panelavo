import { withRequestScope } from "@/server/request-scope";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

function handleGET() {
  return NextResponse.json(
    { status: "ok" },
    { headers: { "cache-control": "no-store" } },
  );
}

export const GET = withRequestScope(handleGET);
