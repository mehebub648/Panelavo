import { withRequestScope } from "@/server/request-scope";
import { GET as protectedResourceMetadata } from "../route";

export const runtime = "nodejs";

function handleGET(request: Request) {
  return protectedResourceMetadata(request);
}

export const GET = withRequestScope(handleGET);
