import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { getZones } from "@/server/cloudflare/store";
import { fail, ok } from "@/server/http";
async function handleGET(request: NextRequest) { try { const { user } = await requireUser(); return ok(await getZones(user.id, request.nextUrl.searchParams.get("refresh") === "true")); } catch (error) { return fail(error); } }

export const GET = withRequestScope(handleGET);
