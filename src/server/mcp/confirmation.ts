import { createHmac } from "node:crypto";
import type { ServerContext } from "@modelcontextprotocol/server";
import { appSecret } from "@/server/auth/session";
import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";

export type McpConfirmationRequest = {
  context: ServerContext;
  tool: string;
  arguments: unknown;
  message: string;
  confirmationPhrase?: string;
};

type ActorBinding = {
  actorId: string;
  credentialId: string;
};

function actorBinding(actor: PanelActor): ActorBinding {
  const actorId = String(actor.user.id ?? "").trim();
  const credentialId = String(actor.credentialId ?? "").trim();
  if (actor.authentication !== "mcp" || !actorId || !credentialId)
    throw new AppError(
      "FORBIDDEN",
      "This action is not attached to an active AI connection.",
      403,
    );
  return { actorId, credentialId };
}

function validateRequestBinding(
  context: ServerContext,
  expected: ActorBinding,
) {
  const clientId = context.http?.authInfo?.clientId?.trim();
  const actor = context.http?.authInfo?.extra?.panelavoActor as
    | PanelActor
    | undefined;
  const actual = actor ? actorBinding(actor) : undefined;
  if (
    !clientId ||
    !actual ||
    actual.actorId !== expected.actorId ||
    actual.credentialId !== expected.credentialId
  )
    throw new AppError(
      "FORBIDDEN",
      "This action is not attached to the current AI connection.",
      403,
    );
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => [
          key,
          canonicalValue((value as Record<string, unknown>)[key]),
        ]),
    );
  return value;
}

/** Retained for callers that use the canonical operation digest in audit data. */
export function mcpConfirmationArgumentsDigest(value: unknown) {
  return createHmac("sha256", appSecret())
    .update("panelavo:mcp-confirmation-arguments:v1\0")
    .update(JSON.stringify(canonicalValue(value)))
    .digest("base64url");
}

export function createMcpConfirmationManager(actor: PanelActor) {
  const binding = actorBinding(actor);

  return {
    async verifyRequestState(_requestState: string, context: ServerContext) {
      validateRequestBinding(context, binding);
      throw new AppError(
        "INVALID_REQUEST",
        "Panelavo no longer accepts a server confirmation continuation. Ask the user in chat, then submit the protected action as a fresh request.",
        409,
      );
    },
    async require({ context }: McpConfirmationRequest) {
      validateRequestBinding(context, binding);
      const inputResponses = context.mcpReq.inputResponses;
      if (
        context.mcpReq.requestState<unknown>() !== undefined ||
        (inputResponses !== undefined &&
          Object.keys(inputResponses).length > 0)
      )
        throw new AppError(
          "INVALID_REQUEST",
          "Panelavo no longer accepts a server confirmation response. Ask the user in chat, then submit the protected action as a fresh request.",
          409,
        );
      return undefined;
    },
  };
}

/** Compatibility no-op for focused tests and older imports. */
export async function clearMcpConfirmationStoreForTests() {}
