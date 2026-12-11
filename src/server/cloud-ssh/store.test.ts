import { beforeEach, describe, expect, it } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import {
  commandDigest,
  consumeCommandNonce,
  createCommandNonce,
  resetCloudSshForTests,
} from "./store";

const actor = {
  authentication: "mcp",
  credentialId: "grant-id",
  cloudPanel: { cookies: {} },
  user: {
    id: "actor-id",
    username: "owner@example.com",
    canCreateSites: true,
  },
} satisfies PanelActor;

describe("Cloud SSH command nonces", () => {
  beforeEach(() => resetCloudSshForTests());

  it("consumes a prepared command exactly once", () => {
    const command = "printf ready";
    const cwd = "app";
    const nonce = createCommandNonce({
      authorizationId: "36f58c46-d784-4eb6-a708-967242026307",
      actor,
      command,
      cwd,
      commandDigest: commandDigest(command, cwd),
      unixUser: "example",
      expiresAt: Date.now() + 60_000,
    });

    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(consumeCommandNonce(nonce)).toMatchObject({ command, cwd });
    expect(consumeCommandNonce(nonce)).toBeNull();
  });

  it("rejects an expired or malformed nonce", () => {
    const nonce = createCommandNonce({
      authorizationId: "36f58c46-d784-4eb6-a708-967242026307",
      actor,
      command: "pwd",
      commandDigest: commandDigest("pwd"),
      unixUser: "example",
      expiresAt: Date.now() - 1,
    });

    expect(consumeCommandNonce(nonce)).toBeNull();
    expect(consumeCommandNonce("not-a-nonce")).toBeNull();
  });
});
