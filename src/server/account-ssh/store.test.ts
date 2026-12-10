import { beforeEach, describe, expect, it } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import { commandDigest, consumeCommandNonce, createCommandNonce, invalidateAuthorizationCommands, resetAccountSshForTests } from "./store";

const actor = { authentication: "mcp", credentialId: "grant", cloudPanel: { cookies: {} }, user: { id: "actor", username: "owner", canCreateSites: true, panelRole: "super-admin" } } satisfies PanelActor;
function pending(expiresAt = Date.now() + 60_000) {
  return { authorizationId: "36f58c46-d784-4eb6-a708-967242026307", actor, command: "id", digest: commandDigest("id"), targetUnixUser: "root", targetUid: 0, timeoutSeconds: 180, expiresAt };
}
describe("Unix account SSH nonces", () => {
  beforeEach(resetAccountSshForTests);
  it("consumes a nonce exactly once", () => {
    const nonce = createCommandNonce(pending());
    expect(consumeCommandNonce(nonce)).toMatchObject({ command: "id", targetUid: 0 });
    expect(consumeCommandNonce(nonce)).toBeNull();
  });
  it("rejects expired and malformed nonces", () => {
    expect(consumeCommandNonce(createCommandNonce(pending(Date.now() - 1)))).toBeNull();
    expect(consumeCommandNonce("bad")).toBeNull();
  });
  it("invalidates every outstanding command during revocation", () => {
    const nonce = createCommandNonce(pending());
    invalidateAuthorizationCommands("36f58c46-d784-4eb6-a708-967242026307");
    expect(consumeCommandNonce(nonce)).toBeNull();
  });
});
