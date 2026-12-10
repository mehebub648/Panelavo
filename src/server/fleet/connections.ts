import { z } from "zod";
import type { PanelActor } from "@/server/auth/site-access";
import {
  getFleetPublicState,
  disconnectFleetNodeFromHub,
  disconnectNodeFromHub,
  renameConnectedServer,
} from "@/server/fleet/service";
import { audit, auditContext } from "@/server/security/log";
import { AppError } from "@/server/cloudpanel/errors";

/** New token-based connections are retired; Panelavo Cloud replaces them. */
export const RETIRED_CONNECTION_MESSAGE =
  "Connecting new servers with tokens is retired. Existing connections keep working; to manage several servers with one sign-in, connect each one to your Panelavo Cloud account.";

const inputSchema = z.discriminatedUnion("action", [
  // Retired actions stay parseable so older clients get a clear answer.
  z.object({ action: z.literal("generate-token") }).passthrough(),
  z.object({ action: z.literal("submit-token") }).passthrough(),
  z
    .object({
      action: z.literal("rename"),
      id: z.string().uuid(),
      nickname: z.string().trim().max(100),
    })
    .strict(),
  z
    .object({
      action: z.literal("disconnect"),
      id: z.string().uuid(),
      direction: z.enum(["outgoing", "incoming"]),
      confirmation: z.literal("DISCONNECT SERVER"),
    })
    .strict(),
]);

export async function listServerConnections() {
  const state = await getFleetPublicState();
  return {
    outgoing: state.nodes.map((item) => ({
      id: item.id,
      label: item.nickname || item.node.label,
      origin: item.node.origin,
      status: item.status,
      fullAccess: true,
    })),
    incoming: state.nodeLinks.map((item) => ({
      id: item.connectionId,
      label: item.nickname || item.hubLabel,
      origin: item.hubOrigin,
      status: item.status,
      fullAccess: item.fullAdmin === true,
    })),
  };
}

export async function manageServerConnections(
  actor: PanelActor,
  submitted: unknown,
) {
  if (actor.user.panelRole !== "super-admin")
    throw new AppError("FORBIDDEN", "Super Admin access is required.", 403);
  const input = inputSchema.parse(submitted);
  if (input.action === "generate-token" || input.action === "submit-token")
    throw new AppError("INVALID_REQUEST", RETIRED_CONNECTION_MESSAGE, 410);
  let result: unknown;
  if (input.action === "rename") {
    await renameConnectedServer(input.id, input.nickname);
    result = { renamed: true };
  } else {
    result =
      input.direction === "outgoing"
        ? await disconnectFleetNodeFromHub(input.id, actor)
        : await disconnectNodeFromHub(actor, input.id);
  }
  await audit(
    `connections.${input.action}`,
    "success",
    auditContext({
      actor: actor.user,
      target: {
        type: "server-connection",
        id: "id" in input ? input.id : "local",
      },
    }),
  );
  return result;
}
