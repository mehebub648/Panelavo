import { withRequestScope } from "@/server/request-scope";
import {
  getMcpPublicUrls,
  mcpAuthorizationServerMetadata,
} from "@/server/mcp/public-url";

export const runtime = "nodejs";

function handleGET(request: Request) {
  try {
    return Response.json(
      mcpAuthorizationServerMetadata(getMcpPublicUrls(request)),
      { headers: { "cache-control": "public, max-age=300" } },
    );
  } catch {
    return Response.json(
      {
        error: "invalid_request",
        error_description: "Invalid public OAuth address.",
      },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
}

export const GET = withRequestScope(handleGET);
