import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/cloudpanel/errors";

const mocks = vi.hoisted(() => ({
  consumeCommandNonce: vi.fn(),
  readCloudSsh: vi.fn(),
  mutateCloudSsh: vi.fn(),
  secretHash: vi.fn(),
  grantActive: vi.fn(),
  getCurrentUser: vi.fn(),
  decorateUser: vi.fn(async (user: unknown) => user),
  getInstallationIdentity: vi.fn(),
  writableSiteForActor: vi.fn(),
  manageSiteSectionForActor: vi.fn(),
}));

vi.mock("./store", () => ({
  approvalToken: vi.fn(),
  commandDigest: (command: string, cwd?: string) => `${cwd ?? ""}\0${command}`,
  consumeCommandNonce: mocks.consumeCommandNonce,
  createCommandNonce: vi.fn(),
  mutateCloudSsh: mocks.mutateCloudSsh,
  newAuthorizationId: vi.fn(),
  readCloudSsh: mocks.readCloudSsh,
  secretHash: mocks.secretHash,
}));
vi.mock("@/server/mcp/oauth", () => ({
  isMcpCloudInterfaceGrantActive: mocks.grantActive,
}));
vi.mock("@/server/cloudpanel", () => ({
  getCloudPanelClient: () => ({ getCurrentUser: mocks.getCurrentUser }),
}));
vi.mock("@/server/auth/panel-roles", () => ({ decorateUser: mocks.decorateUser }));
vi.mock("@/server/auth/site-access", () => ({
  writableSiteForActor: mocks.writableSiteForActor,
}));
vi.mock("@/server/sites/site-section-service", () => ({
  manageSiteSectionForActor: mocks.manageSiteSectionForActor,
}));
vi.mock("@/server/registration/identity", () => ({
  getInstallationIdentity: mocks.getInstallationIdentity,
}));
vi.mock("@/server/sites/panel-self", () => ({ getPanelPublicDomain: vi.fn() }));

import { decideCloudSshAuthorization, executeCloudSshCommand } from "./service";

const preparedActor = {
  authentication: "mcp" as const,
  credentialId: "grant-id",
  cloudPanel: { cookies: {} },
  user: {
    id: "actor-id",
    username: "owner@example.com",
    canCreateSites: true,
  },
};
const authorization = {
  id: "36f58c46-d784-4eb6-a708-967242026307",
  connectionId: "0da0b186-51dc-4de4-bd62-14ee446c560c",
  cloudAccountId: "cloud-account",
  cloudUsername: "Cloud owner",
  actorId: "actor-id",
  actorUsername: "owner@example.com",
  grantId: "grant-id",
  domain: "example.com",
  siteId: "site-id",
  unixUser: "example",
  publicKey: "ssh-ed25519 key",
  publicKeyFingerprint: "SHA256:key",
  status: "approved" as const,
  createdAt: new Date().toISOString(),
  expiresAt: Date.now() + 60_000,
};

describe("Cloud SSH command live authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.consumeCommandNonce.mockReturnValue({
      authorizationId: authorization.id,
      actor: preparedActor,
      command: "pwd",
      commandDigest: "\0pwd",
      unixUser: "example",
      expiresAt: Date.now() + 60_000,
    });
    mocks.readCloudSsh.mockImplementation((select: (state: unknown) => unknown) =>
      select({ authorizations: [authorization] }),
    );
    mocks.mutateCloudSsh.mockImplementation((operation: (state: unknown) => unknown) =>
      operation({ authorizations: [authorization] }),
    );
    mocks.secretHash.mockReturnValue("approval-hash");
    mocks.getCurrentUser.mockResolvedValue({ ...preparedActor.user });
    mocks.grantActive.mockResolvedValue(true);
    mocks.getInstallationIdentity.mockResolvedValue({ publicIp: "203.0.113.10" });
    mocks.writableSiteForActor.mockResolvedValue({
      site: { id: "site-id", domain: "example.com", siteUser: "example" },
    });
    mocks.manageSiteSectionForActor.mockResolvedValue({ output: "/home/example", exitCode: 0 });
  });

  it("uses the current decorated user and blocks a permission downgrade", async () => {
    mocks.decorateUser.mockResolvedValue({
      ...preparedActor.user,
      canCreateSites: false,
      panelRole: "user",
    });
    mocks.writableSiteForActor.mockRejectedValue(
      new AppError("FORBIDDEN", "Website write access was revoked.", 403),
    );

    await expect(
      executeCloudSshCommand({
        authorizationId: authorization.id,
        nonce: "n".repeat(43),
        transportUser: "panelavo-cloud",
      }),
    ).rejects.toThrow("Website write access was revoked.");
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });

  it("blocks a grant revoked after the command was prepared", async () => {
    mocks.grantActive.mockResolvedValue(false);

    await expect(
      executeCloudSshCommand({
        authorizationId: authorization.id,
        nonce: "n".repeat(43),
        transportUser: "panelavo-cloud",
      }),
    ).rejects.toThrow("no longer active");
    expect(mocks.writableSiteForActor).not.toHaveBeenCalled();
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });

  it("blocks a changed site Unix identity", async () => {
    mocks.writableSiteForActor.mockResolvedValue({
      site: { id: "site-id", domain: "example.com", siteUser: "replacement" },
    });

    await expect(
      executeCloudSshCommand({
        authorizationId: authorization.id,
        nonce: "n".repeat(43),
        transportUser: "panelavo-cloud",
      }),
    ).rejects.toThrow("identity or assignment changed");
    expect(mocks.manageSiteSectionForActor).not.toHaveBeenCalled();
  });

  it("rejects any SSH transport user other than the dedicated account", async () => {
    await expect(
      executeCloudSshCommand({
        authorizationId: authorization.id,
        nonce: "n".repeat(43),
        transportUser: "example",
      }),
    ).rejects.toThrow("invalid, expired, or already used");
    expect(mocks.getCurrentUser).not.toHaveBeenCalled();
  });

  it("does not install a key when live write access disappears during approval", async () => {
    const pending = {
      ...authorization,
      status: "pending" as const,
      approvalTokenHash: "approval-hash",
    };
    const access = {
      site: { id: "site-id", domain: "example.com", siteUser: "example" },
      client: {
        getSiteSection: vi.fn().mockResolvedValue({
          capability: "cloud-ssh-v1",
          hostKey: "ssh-ed25519 host-key",
          hostKeyFingerprint: "SHA256:host",
        }),
        manageSiteSection: vi.fn(),
      },
    };
    mocks.readCloudSsh.mockImplementation((select: (state: unknown) => unknown) =>
      select({ authorizations: [pending] }),
    );
    mocks.mutateCloudSsh.mockImplementation((operation: (state: unknown) => unknown) =>
      operation({ authorizations: [pending] }),
    );
    mocks.writableSiteForActor
      .mockResolvedValueOnce(access)
      .mockResolvedValueOnce(access)
      .mockRejectedValueOnce(
        new AppError("FORBIDDEN", "Website write access was revoked.", 403),
      );

    await expect(
      decideCloudSshAuthorization(preparedActor, {
        id: pending.id,
        token: "approval-token",
        decision: "approve",
      }),
    ).rejects.toThrow("Website write access was revoked.");
    expect(access.client.manageSiteSection).not.toHaveBeenCalled();
    expect(pending.status).toBe("pending");
  });
});
