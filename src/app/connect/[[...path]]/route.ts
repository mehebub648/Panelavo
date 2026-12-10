import { withRequestScope } from "@/server/request-scope";
import { pluginHttp } from "@/server/plugin/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 1800;
export const GET = withRequestScope(pluginHttp);
export const POST = withRequestScope(pluginHttp);
export const DELETE = withRequestScope(pluginHttp);
