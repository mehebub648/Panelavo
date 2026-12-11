import { randomBytes } from "node:crypto";
import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import {
  parsePublicOrigin,
  postPublicJson,
} from "@/server/network/public-origin";
import { audit } from "@/server/security/log";
import {
  getPanelAddressState,
  savePanelAddressState,
} from "@/server/settings/panel-address-store";

const nonce = () => randomBytes(32).toString("base64url");

export function answerAddressProof(challenge: string) {
  const state = getPanelAddressState();
  if (
    !state.proof ||
    state.proof.expiresAt < Date.now() ||
    state.proof.challenge !== challenge
  )
    throw new AppError("FORBIDDEN", "Address verification expired.", 403);
  return { proof: state.proof.response };
}

/** The new origin must answer a one-minute challenge that only this panel knows. */
async function proveSamePanel(origin: string) {
  const proof = {
    challenge: nonce(),
    response: nonce(),
    expiresAt: Date.now() + 60_000,
  };
  savePanelAddressState({ ...getPanelAddressState(), proof });
  try {
    const response = await postPublicJson<{
      success: boolean;
      data: { proof: string };
    }>(origin, "/api/panel-address/proof", { challenge: proof.challenge });
    if (response.data?.proof !== proof.response)
      throw new Error("Different panel");
  } catch {
    throw new AppError(
      "INVALID_REQUEST",
      "The new address must route to this same panel with a valid HTTPS certificate, without redirects. Check its DNS and CloudPanel domain/SSL configuration; the current address is unchanged.",
      400,
    );
  } finally {
    const current = getPanelAddressState();
    delete current.proof;
    savePanelAddressState(current);
  }
}

let changing = false;
export async function changePanelAddress(
  originInput: string,
  previousOrigin: string,
  actor: PanelActor,
) {
  if (
    actor.authentication !== "session" ||
    actor.user.panelRole !== "super-admin"
  )
    throw new AppError(
      "FORBIDDEN",
      "Change the address as an authorized Super Admin.",
      403,
    );
  if (changing)
    throw new AppError(
      "INVALID_REQUEST",
      "An address change is already running.",
      409,
    );
  changing = true;
  try {
    const origin = parsePublicOrigin(originInput);
    const address = getPanelAddressState();
    // Releases with connected servers could leave a change pending; repeating
    // it with the same address completes it.
    if (address.pending && address.pending.origin !== origin)
      throw new AppError(
        "INVALID_REQUEST",
        "Finish the pending address change first.",
        409,
      );
    if (!address.pending && origin === previousOrigin) return { origin };
    await proveSamePanel(origin);
    const current = getPanelAddressState();
    const previous =
      current.pending?.previousOrigin ?? parsePublicOrigin(previousOrigin);
    current.revision = current.pending?.revision ?? current.revision + 1;
    current.origin = origin;
    current.previousOrigins = [
      ...new Set([...current.previousOrigins, previous]),
    ];
    delete current.pending;
    savePanelAddressState(current);
    await audit("panel.address.change", "success", {
      actor: actor.user,
      origin,
    });
    return { origin };
  } finally {
    changing = false;
  }
}
