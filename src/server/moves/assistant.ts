import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import { getMoveDns, pointMoveDns } from "./dns";
import {
  endOutgoingMove,
  getIncomingMove,
  listIncomingMoves,
  listOutgoingMoves,
  manageIncomingMove,
  readMoveLog,
  type IncomingMove,
} from "./service";

// AI apps can follow a move and carry out its steps. Connecting two servers
// stays in the browser: it hands over every password of a website, so a person
// decides about it. The codes for that are therefore never returned here.

function withoutCode(move: IncomingMove) {
  const { code, ...rest } = move;
  return { ...rest, waitingForWebsite: code !== undefined };
}

export async function readSiteMoves(
  actor: PanelActor,
  input: { moveId?: string },
) {
  if (!input.moveId) {
    const [incoming, outgoing] = await Promise.all([
      listIncomingMoves(actor),
      listOutgoingMoves(actor),
    ]);
    return {
      incoming: incoming.map(withoutCode),
      outgoing: outgoing.map(({ matchCode: _hidden, ...move }) => move),
    };
  }
  const move = await getIncomingMove(actor, input.moveId);
  const [dns, log] = await Promise.all([
    getMoveDns(actor, move.id).catch(() => null),
    readMoveLog(actor, move.id).catch(() => null),
  ]);
  return {
    move: withoutCode(move),
    dns,
    log: log?.lines.slice(-40) ?? [],
  };
}

export type AssistantMoveInput =
  | { action: "check" | "cancel" | "finish"; moveId: string }
  | { action: "copy"; moveId: string; digest: string; agreed: boolean }
  | { action: "switch"; moveId: string; acceptLongDowntime?: boolean }
  | { action: "return"; moveId: string; confirmation: string }
  | {
      action: "point-dns";
      moveId: string;
      name: string;
      replace?: boolean;
      removeIpv6?: boolean;
    }
  | { action: "end-access"; domain: string };

export async function manageSiteMoves(
  actor: PanelActor,
  input: AssistantMoveInput,
) {
  if (input.action === "end-access") {
    const move = await endOutgoingMove(actor, input.domain);
    return { ended: true, state: move?.move?.state ?? null };
  }
  const { moveId } = input;
  if (input.action === "point-dns")
    return pointMoveDns(actor, moveId, {
      name: input.name,
      replace: input.replace ?? false,
      removeIpv6: input.removeIpv6 ?? false,
    });
  if (input.action === "return") {
    const { move } = await getIncomingMove(actor, moveId);
    if (!move || input.confirmation !== move.websites[0]?.domain)
      throw new AppError(
        "INVALID_REQUEST",
        "Going back loses what visitors changed since the switch. Pass the website's address on this server as confirmation.",
        400,
      );
  }
  const step =
    input.action === "copy"
      ? { action: "copy", digest: input.digest, agreed: input.agreed }
      : input.action === "switch"
        ? {
            action: "switch",
            ...(input.acceptLongDowntime ? { acceptLongDowntime: true } : {}),
          }
        : { action: input.action === "finish" ? "close" : input.action };
  return withoutCode(await manageIncomingMove(actor, moveId, step));
}
