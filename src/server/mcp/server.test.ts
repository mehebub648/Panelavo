import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";
import { createMcpConfirmationManager } from "./confirmation";

const actor: PanelActor = {
  user: {
    id: "42",
    username: "alice",
    panelRole: "admin",
    canCreateSites: true,
  },
  cloudPanel: {
    cookies: {},
    usernameHint: "alice",
    cliAuthenticated: true,
  },
  authentication: "mcp",
  credentialId: "grant-1",
};

function context({
  activeActor = actor,
  inputResponses,
  requestState,
  clientId = "client-a",
}: {
  activeActor?: PanelActor;
  inputResponses?: Record<string, unknown>;
  requestState?: unknown;
  clientId?: string;
} = {}) {
  return {
    mcpReq: {
      method: "tools/call",
      inputResponses,
      requestState: <T>() => requestState as T | undefined,
    },
    http: {
      authInfo: {
        token: "redacted",
        clientId,
        scopes: ["panelavo:access"],
        extra: { panelavoActor: activeActor },
      },
    },
  } as unknown as ServerContext;
}


describe("MCP website action confirmation", () => {
  it("allows a fresh protected call without server elicitation", () => {
    const manager = createMcpConfirmationManager(actor);

    expect(() => manager.require(context())).not.toThrow();
  });

  it("requires an authenticated MCP actor and credential", () => {
    expect(() =>
      createMcpConfirmationManager({
        ...actor,
        authentication: "session",
      }),
    ).toThrow(/active AI connection/i);
    expect(() =>
      createMcpConfirmationManager({ ...actor, credentialId: undefined }),
    ).toThrow(/active AI connection/i);
  });

  it("requires the current MCP client and the same live actor binding", () => {
    const manager = createMcpConfirmationManager(actor);

    expect(() => manager.require(context({ clientId: "" }))).toThrow(
      /current AI connection/i,
    );
    expect(() =>
      manager.require(
        context({ activeActor: { ...actor, credentialId: "grant-2" } }),
      ),
    ).toThrow(/current AI connection/i);
    expect(() =>
      manager.require(
        context({
          activeActor: { ...actor, user: { ...actor.user, id: "99" } },
        }),
      ),
    ).toThrow(/current AI connection/i);
  });

  it("rejects legacy server-confirmation continuations", async () => {
    const manager = createMcpConfirmationManager(actor);
    const legacyState = { version: 1, tool: "panelavo_deploy_site" };

    expect(() =>
      manager.require(
        context({
          requestState: legacyState,
          inputResponses: {
            panelavo_confirmation: {
              action: "accept",
              content: { confirm: true },
            },
          },
        }),
      ),
    ).toThrow(/no longer accepts a server confirmation response/i);
    await expect(
      manager.verifyRequestState("legacy-state", context()),
    ).rejects.toThrow(/submit the protected action as a fresh request/i);
  });
});
