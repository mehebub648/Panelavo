import type { AuthInfo } from "@modelcontextprotocol/server";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import { resolveMcpActor } from "@/server/mcp/oauth";
import { createPanelavoMcpServer } from "@/server/mcp/server";
import { withPanelavoSkills } from "@/server/mcp/skills";
import {
  getMcpPublicUrls,
  type McpPublicUrls,
} from "@/server/mcp/public-url";
import { createLegacyMcpHandler } from "./legacy-handler";

function getActor(authInfo?: AuthInfo) {
  if (!authInfo) throw new Error("MCP authentication is required.");
  return resolveMcpActor(authInfo);
}

function cloudInterfaceEnabled(authInfo?: AuthInfo) {
  return authInfo?.extra?.panelavoCloudInterface === true;
}

function scopes(authInfo?: AuthInfo) {
  return authInfo?.scopes ?? [];
}

const createServer = (authInfo?: AuthInfo) =>
  withPanelavoSkills(
    createPanelavoMcpServer(getActor(authInfo), {
      cloudInterface: cloudInterfaceEnabled(authInfo),
      scopes: scopes(authInfo),
    }),
  );

const handler = createMcpHandler(
  ({ authInfo }) => createServer(authInfo),
  {
    legacy: "reject",
    responseMode: "auto",
    onerror(error) {
      console.error("MCP request failed:", error.message);
    },
  },
);

const legacyHandler = createLegacyMcpHandler(createServer);

function allowedHostname(request: Request, urls?: McpPublicUrls) {
  return new URL((urls ?? getMcpPublicUrls(request)).origin).hostname;
}

export function validateMcpRequestOrigin(
  request: Request,
  urls?: McpPublicUrls,
) {
  const host = allowedHostname(request, urls);
  const hostHeader = request.headers.get("host")?.split(":")[0]?.toLowerCase();
  const productionLoopbackProxy =
    process.env.NODE_ENV === "production" &&
    (hostHeader === "127.0.0.1" ||
      hostHeader === "localhost" ||
      hostHeader === "[::1]");
  return (
    (productionLoopbackProxy
      ? undefined
      : hostHeaderValidationResponse(request, [host])) ??
    (productionLoopbackProxy
      ? undefined
      : originValidationResponse(request, [host]))
  );
}

export async function serveMcpRequest(request: Request, authInfo: AuthInfo) {
  if (await isLegacyRequest(request)) return legacyHandler(request, authInfo);
  return handler.fetch(request, { authInfo });
}
