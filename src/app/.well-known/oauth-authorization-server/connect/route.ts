import { withRequestScope } from "@/server/request-scope";
import { pluginHttp } from "@/server/plugin/http";

export const GET = withRequestScope(pluginHttp);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
