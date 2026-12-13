import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { AppError } from "@/server/cloudpanel/errors";
import { fail } from "@/server/http";
import { pluginUrls } from "@/server/plugin/config";
import {
  buildPanelavoClaudePluginZip,
  buildPanelavoPluginZip,
} from "@/server/plugin/package";

const packages = {
  // The default stays the portable ChatGPT/Codex package for existing links.
  openai: { build: buildPanelavoPluginZip, file: "panelavo-plugin.zip" },
  claude: {
    build: buildPanelavoClaudePluginZip,
    file: "panelavo-claude-plugin.zip",
  },
} as const;

async function handleGET(request: NextRequest) {
  try {
    await requireUser({ allowDuringUpdate: true });
    const client = request.nextUrl.searchParams.get("client") ?? "openai";
    if (client !== "openai" && client !== "claude")
      throw new AppError(
        "INVALID_REQUEST",
        "Choose the openai or claude plugin package.",
        400,
      );
    const selected = packages[client];
    const urls = pluginUrls(request);
    const archive = await selected.build(urls);
    return new Response(new Uint8Array(archive), {
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": `attachment; filename="${selected.file}"`,
        "content-type": "application/zip",
      },
    });
  } catch (error) {
    return fail(error);
  }
}

export const GET = withRequestScope(handleGET);
