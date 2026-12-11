import type { ServerContext } from "@modelcontextprotocol/server";
import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";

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

/**
 * Protected actions get no server-side confirmation round trip: the AI asks
 * the user in chat before calling (conversation policy). What remains binds
 * each protected call to this connection's live subject and rejects the
 * retired continuations (request state and input responses).
 */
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
    require(context: ServerContext) {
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
    },
  };
}
