import { describe, expect, it, vi } from "vitest";
import {
  certificateIssueErrorMessage,
  createdSiteFromBridge,
  LiveCloudPanelClient,
  privilegedErrorMessage,
  siteUpdateErrorMessage,
  siteSectionBridgeError,
  siteSectionTimeout,
  vpnBridgeError,
} from "./live-client";

describe("managed account SSH authority", () => {
  const session = {
    cookies: {},
    usernameHint: "mukut",
    userId: "1",
    cliAuthenticated: true,
  };
  const target = {
    username: "root",
    uid: 0,
    gid: 0,
    home: "/root",
    shell: "/bin/bash",
    hostKey: "ssh-ed25519 test",
    hostKeyFingerprint: "SHA256:test",
  };

  it("accepts the live raw CloudPanel admin role before calling the broker", async () => {
    const client = new LiveCloudPanelClient();
    const current = vi.spyOn(client, "getCurrentUser").mockResolvedValue({
      id: "1",
      username: "mukut",
      role: "admin",
      canCreateSites: true,
      status: true,
    });
    const bridge = vi
      .spyOn(
        client as unknown as {
          bridge: (input: unknown) => Promise<unknown>;
        },
        "bridge",
      )
      .mockResolvedValue({ ok: true, data: target });

    await expect(
      client.manageAccountSsh(session, {
        action: "inspect",
        targetUnixUser: "root",
      }),
    ).resolves.toEqual(target);
    expect(current).toHaveBeenCalledWith(session);
    expect(bridge).toHaveBeenCalledWith({
      action: "account-ssh",
      username: "mukut",
      operation: { action: "inspect", targetUnixUser: "root" },
    });
  });

  it.each([
    { role: "user" as const, status: true },
    { role: "site-manager" as const, status: true },
    { role: "admin" as const, status: false },
  ])("rejects a non-Super-Admin live identity", async (identity) => {
    const client = new LiveCloudPanelClient();
    vi.spyOn(client, "getCurrentUser").mockResolvedValue({
      id: "1",
      username: "mukut",
      canCreateSites: true,
      ...identity,
    });
    const bridge = vi.spyOn(
      client as unknown as { bridge: (input: unknown) => Promise<unknown> },
      "bridge",
    );

    await expect(
      client.manageAccountSsh(session, {
        action: "inspect",
        targetUnixUser: "root",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(bridge).not.toHaveBeenCalled();
  });
});

describe("durable privileged operations", () => {
  it("passes the operation UUID at the top level for every durable broker action", async () => {
    const client = new LiveCloudPanelClient();
    const operationId = "11111111-1111-4111-8111-111111111111";
    vi.spyOn(
      client as unknown as {
        requireSiteAccess: () => Promise<{ panelAdmin: boolean }>;
      },
      "requireSiteAccess",
    ).mockResolvedValue({ panelAdmin: false });
    const bridge = vi.spyOn(
      client as unknown as {
        bridge: (input: Record<string, unknown>) => Promise<unknown>;
      },
      "bridge",
    );
    bridge.mockResolvedValue({ ok: true, data: {} });
    const execution = { operationId };
    const session = {
      cookies: {},
      usernameHint: "owner",
      cliAuthenticated: true,
    };

    await client.manageSiteSection(
      session,
      "site.test",
      "actions",
      { action: "deployment" },
      execution,
    );
    await client.manageSiteRelease(
      session,
      "site.test",
      { action: "list" },
      execution,
    );
    await client.manageSiteRecovery(
      session,
      "site.test",
      { action: "diagnose-proxy" },
      execution,
    );
    await client.manageSiteDatastore(
      session,
      "site.test",
      { action: "inspect", driver: "lancedb", path: "data/lancedb" },
      execution,
    );

    expect(bridge).toHaveBeenCalledTimes(4);
    for (const [input] of bridge.mock.calls)
      expect(input).toMatchObject({ operationId });
  });
});

describe("createdSiteFromBridge", () => {
  it("keeps the authoritative CloudPanel site identity", () => {
    const site = createdSiteFromBridge(
      {
        site: {
          id: "23001",
          domain: "example.test",
          type: "php",
          url: "https://example.test",
        },
      },
      "EXAMPLE.TEST",
    );

    expect(site.id).toBe("23001");
  });

  it("rejects a creation response without a matching site", () => {
    expect(() => createdSiteFromBridge({}, "example.test")).toThrow(
      "created website identity",
    );
    expect(() =>
      createdSiteFromBridge(
        {
          site: {
            id: "23001",
            domain: "other.test",
            url: "https://other.test",
          },
        },
        "example.test",
      ),
    ).toThrow("created website identity");
  });
});

describe("siteSectionTimeout", () => {
  it("keeps the bounded timeout policy explicit", () => {
    expect(siteSectionTimeout("actions")).toBe(1_850_000);
    expect(siteSectionTimeout("backups")).toBe(1_850_000);
    expect(siteSectionTimeout("file-manager")).toBe(620_000);
    expect(siteSectionTimeout("git")).toBe(300_000);
    expect(siteSectionTimeout("terminal")).toBe(200_000);
    expect(siteSectionTimeout("env")).toBe(60_000);
    expect(siteSectionTimeout("domains")).toBeUndefined();
  });
});

describe("siteSectionBridgeError", () => {
  const rejectedRoot = {
    ok: false,
    code: "SITE_PATH_INVALID",
    data: {
      kind: "application",
      requested: "/home/site-20006/htdocs/example.com",
      resolved: "/home/site-20006/private/public",
      boundary: "/home/site-20006/htdocs",
    },
  };

  it("explains the rejected root and canonical containment boundary", () => {
    const error = siteSectionBridgeError(rejectedRoot);
    expect(error).toMatchObject({ code: "INVALID_REQUEST", status: 400 });
    expect(error.message).toContain(rejectedRoot.data.requested);
    expect(error.message).toContain(rejectedRoot.data.resolved);
    expect(error.message).toContain(rejectedRoot.data.boundary);
  });

  it("preserves the same path diagnosis for native section reads", async () => {
    const client = new LiveCloudPanelClient();
    vi.spyOn(
      client as unknown as { bridge: (input: unknown) => Promise<unknown> },
      "bridge",
    ).mockResolvedValue(rejectedRoot);
    await expect(client.getSiteSection({ cookies: {}, cliAuthenticated: true, usernameHint: "owner" }, "example.com", "certificates")).rejects.toMatchObject({
      code: "INVALID_REQUEST",
      status: 400,
      message: expect.stringContaining(rejectedRoot.data.resolved),
    });
  });

  it("reports a serving-root rejection during a settings update", async () => {
    const client = new LiveCloudPanelClient();
    vi.spyOn(
      client as unknown as { requireSiteAccess: () => Promise<{ panelAdmin: boolean }> },
      "requireSiteAccess",
    ).mockResolvedValue({ panelAdmin: false });
    vi.spyOn(
      client as unknown as { bridge: (input: unknown) => Promise<unknown> },
      "bridge",
    ).mockResolvedValue({ ...rejectedRoot, data: { ...rejectedRoot.data, kind: "serving" } });
    await expect(client.updateSite({ cookies: {}, cliAuthenticated: true, usernameHint: "owner" }, "example.com", { rootDirectory: "example.com/public" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
      status: 400,
      message: expect.stringContaining("Serving root"),
    });
  });

  it("does not expose arbitrary broker output as a path diagnosis", () => {
    const error = siteSectionBridgeError({ ...rejectedRoot, data: { ...rejectedRoot.data, resolved: "secret output\ninvalid" }, message: "secret output" });
    expect(error.code).toBe("INVALID_REQUEST");
    expect(error.message).not.toContain("secret output");
  });

  it("returns the file-manager upload limit", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "UPLOAD_TOO_LARGE",
    });
    expect(error.status).toBe(413);
    expect(error.message).toContain("64 MiB");
  });

  it("explains a non-empty clone target", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "DIRECTORY_NOT_EMPTY",
    });
    expect(error.status).toBe(409);
    expect(error.message).toContain("preserve them before cloning");
    expect(error.message).not.toContain("remove the existing files");
  });

  it("turns Git authentication output into a safe action", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "GIT_FAILED",
      message: "git@github.com: Permission denied (publickey).",
    });
    expect(error.status).toBe(422);
    expect(error.message).toContain("public deployment key");
    expect(error.message).not.toContain("git@github.com");
  });

  it("reports a concurrent operation as a retryable conflict", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "OPERATION_BUSY",
    });
    expect(error.status).toBe(409);
    expect(error.message).toContain("already running");
  });

  it.each([
    ["error: Your local changes would be overwritten by checkout", "protect your local files"],
    ["fatal: Not possible to fast-forward, aborting.", "different commits"],
    ["fatal: The current branch main has no upstream branch", "no usable upstream"],
    ["error: you need to resolve your current index first", "conflict recovery"],
    ["fatal: unable to auto-detect email address", "commit identity"],
    ["fatal: ambiguous argument 'HEAD': unknown revision", "no first commit"],
    ["Host key verification failed.", "published fingerprint"],
    ["fatal: Could not resolve host: example.test", "could not reach"],
    ["fatal: invalid reference: missing", "choose an available branch"],
  ])("classifies %s without exposing command output", (message, recovery) => {
    const error = siteSectionBridgeError({ ok: false, code: "GIT_FAILED", message });
    expect(error.message).toContain(recovery);
    expect(error.message).not.toContain("fatal:");
  });

  it("surfaces the bridge's specific reason for a failed change", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "SITE_UPDATE_FAILED",
      message: 'Database export failed for "app": clpctl error',
    });
    expect(error.status).toBe(502);
    expect(error.message).toContain("Database export failed");
  });

  it("falls back to a generic message when the bridge sends no detail", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "SITE_UPDATE_FAILED",
    });
    expect(error.status).toBe(502);
    expect(error.message).toBe("The server could not apply the change.");
  });

  it("does not expose unsafe Compose details returned by the bridge", () => {
    const error = siteSectionBridgeError({
      ok: false,
      code: "UNSAFE_COMPOSE",
      message: "bind mount /etc/shadow",
    });
    expect(error.status).toBe(422);
    expect(error.message).toContain("host safety policy");
    expect(error.message).not.toContain("/etc/shadow");
  });
});

describe("certificateIssueErrorMessage", () => {
  it("names the address Let's Encrypt could not validate", () => {
    const message = certificateIssueErrorMessage(
      "www.site.example: Domain could not be validated, error message: error type: urn:ietf:params:acme:error:connection, error detail: 2a02:4780::1: Fetching http://www.site.example/.well-known/acme-challenge/abc: Error getting validation data",
    );
    expect(message).toContain("could not validate www.site.example");
    expect(message).not.toContain("2a02");
    expect(message).not.toContain("acme-challenge/abc");
  });

  it("never echoes a name that is not a hostname", () => {
    expect(
      certificateIssueErrorMessage(
        "<script>x</script>: Domain could not be validated",
      ),
    ).toBe("The server could not install the certificate.");
  });

  it("explains rate limits and keeps the fallback otherwise", () => {
    expect(
      certificateIssueErrorMessage(
        "urn:ietf:params:acme:error:rateLimited: too many certificates",
      ),
    ).toContain("rate limit");
    expect(certificateIssueErrorMessage("unexpected")).toBe(
      "The server could not install the certificate.",
    );
  });
});

describe("privilegedErrorMessage", () => {
  it("keeps SSL validation errors specific instead of mapping to db-name rules", () => {
    expect(
      privilegedErrorMessage(
        "Validation failed for one or more domains while issuing the certificate.",
        "The server could not install the certificate.",
      ),
    ).toBe("The server could not install the certificate.");
  });

  it("maps database identifier validation errors to the expected guidance", () => {
    expect(
      privilegedErrorMessage(
        "databaseUserName is not valid",
        "The server could not create the database.",
      ),
    ).toBe(
      "Use 2–50 characters, starting with a letter and containing only letters, numbers, and hyphens.",
    );
  });
});

describe("siteUpdateErrorMessage", () => {
  const fallback = "The server could not update the website.";

  it("surfaces safe port ownership and reservation details", () => {
    expect(
      siteUpdateErrorMessage(
        {
          code: "INVALID_REQUEST",
          message: "Port 31001 is reserved by another CloudPanel website.",
        },
        fallback,
      ),
    ).toBe("Port 31001 is reserved by another CloudPanel website.");
    expect(
      siteUpdateErrorMessage(
        {
          code: "INVALID_REQUEST",
          message:
            "Port 31001 is listening, but it is not a loopback listener owned by this project.",
        },
        fallback,
      ),
    ).toContain("not a loopback listener owned by this project");
  });

  it("explains whether a failed upstream change was restored", () => {
    expect(
      siteUpdateErrorMessage(
        {
          code: "INVALID_REQUEST",
          message:
            "The selected upstream stopped responding while CloudPanel was updated. The previous proxy setting was restored.",
        },
        fallback,
      ),
    ).toContain("previous proxy setting was restored");
    expect(
      siteUpdateErrorMessage(
        {
          code: "BRIDGE_FAILED",
          message:
            "The selected upstream stopped responding, and Panelavo could not restore the previous proxy setting automatically.",
        },
        fallback,
      ),
    ).toContain("could not restore");
  });

  it("keeps unexpected bridge output behind the generic error", () => {
    expect(
      siteUpdateErrorMessage(
        {
          code: "BRIDGE_FAILED",
          message: "Failed while reading /etc/shadow: secret output",
        },
        fallback,
      ),
    ).toBe(fallback);
    expect(
      siteUpdateErrorMessage(
        {
          code: "BRIDGE_FAILED",
          message: "Port 31001 is reserved by another CloudPanel website.",
        },
        fallback,
      ),
    ).toBe(fallback);
  });
});

describe("vpnBridgeError", () => {
  it("keeps conflicts actionable without exposing arbitrary broker output", () => {
    const conflict = vpnBridgeError({
      ok: false,
      code: "VPN_CONFLICT",
      message: "UDP port 51820 is already in use.",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.message).toContain("51820");

    const failure = vpnBridgeError({
      ok: false,
      code: "BRIDGE_FAILED",
      message: "",
    });
    expect(failure.status).toBe(502);
    expect(failure.message).toBe("The server could not apply the VPN change.");
  });
});
