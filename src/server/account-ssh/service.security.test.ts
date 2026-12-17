import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  grant: vi.fn(), currentUser: vi.fn(), manage: vi.fn(), decorate: vi.fn(async (value: unknown) => value),
  read: vi.fn(), mutate: vi.fn(), consume: vi.fn(), digest: vi.fn(() => "digest"),
}));
vi.mock("@/server/mcp/oauth", () => ({ isMcpCloudInterfaceGrantActive: mocks.grant }));
vi.mock("@/server/cloudpanel", () => ({ getCloudPanelClient: () => ({ getCurrentUser: mocks.currentUser, manageAccountSsh: mocks.manage }) }));
vi.mock("@/server/auth/panel-roles", () => ({ decorateUser: mocks.decorate }));
vi.mock("@/server/registration/identity", () => ({ getInstallationIdentity: vi.fn(async () => ({ publicIp: "203.0.113.5" })) }));
vi.mock("@/server/sites/panel-self", () => ({ getPanelPublicDomain: vi.fn(() => "panel.example") }));
vi.mock("./store", () => ({
  approvalToken: vi.fn(() => ({ token: "token", hash: "hash" })), commandDigest: mocks.digest,
  consumeCommandNonce: mocks.consume, createCommandNonce: vi.fn(() => "n".repeat(43)), invalidateAuthorizationCommands: vi.fn(),
  mutateAccountSsh: mocks.mutate, newAuthorizationId: vi.fn(() => "36f58c46-d784-4eb6-a708-967242026307"),
  readAccountSsh: mocks.read, secretHash: vi.fn(() => "hash"),
}));
import { claimAccountSshCommand, decideAccountSshAuthorization, getAccountSshAuthorization, requestAccountSshAuthorization, revokeAccountSshAuthorization } from "./service";

const actor = { authentication: "mcp" as const, credentialId: "grant", cloudPanel: { cookies: {} }, user: { id: "actor", username: "owner", canCreateSites: true, panelRole: "super-admin" as const } };
const target = { username: "root", uid: 0, gid: 0, home: "/root", shell: "/bin/bash", hostKey: "ssh-ed25519 host", hostKeyFingerprint: "SHA256:host" };
const authorization = { id: "36f58c46-d784-4eb6-a708-967242026307", connectionId: "5521a868-65e8-4f25-a1ac-012b187f486a", cloudAccountId: "cloud", cloudUsername: "cloud", actorId: "actor", actorUsername: "owner", grantId: "grant", targetUnixUser: "root", targetUid: 0, targetGid: 0, targetHome: "/root", targetShell: "/bin/bash", publicKey: "ssh-ed25519 key", publicKeyFingerprint: "SHA256:key", ...target, status: "pending" as const, createdAt: new Date().toISOString(), expiresAt: Date.now() + 60_000, approvalTokenHash: "hash" };

describe("Unix account SSH live security", () => {
  beforeEach(() => {
    vi.clearAllMocks(); mocks.grant.mockResolvedValue(true); mocks.currentUser.mockResolvedValue(actor.user); mocks.manage.mockResolvedValue(target);
    mocks.read.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [authorization] }));
    mocks.mutate.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [{ ...authorization }] }));
  });
  it("requires the exact root warning and does not install the key before it", async () => {
    await expect(decideAccountSshAuthorization(actor, { id: authorization.id, token: "token", decision: "approve" })).rejects.toThrow("root authorization warning");
    expect(mocks.manage).toHaveBeenCalledTimes(1);
  });
  it("installs the forced root key only after the exact unrestricted warning", async () => {
    await expect(decideAccountSshAuthorization(actor, { id: authorization.id, token: "token", decision: "approve", rootConfirmation: "AUTHORIZE UNRESTRICTED ROOT COMMANDS" })).resolves.toMatchObject({ status: "approved", unixUser: "root", uid: 0, isRoot: true });
    expect(mocks.manage).toHaveBeenLastCalledWith(actor.cloudPanel, expect.objectContaining({ action: "authorize", targetUnixUser: "root", expectedUid: 0 }));
  });
  it("allows an explicitly approved non-root account without the root phrase", async () => {
    const row = { ...authorization, targetUnixUser: "deploy", targetUid: 1001, targetGid: 1001, targetHome: "/home/deploy", username: "deploy", uid: 1001, gid: 1001, home: "/home/deploy" };
    mocks.read.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [row] }));
    mocks.mutate.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [{ ...row }] }));
    mocks.manage.mockResolvedValue({ ...target, username: "deploy", uid: 1001, gid: 1001, home: "/home/deploy" });
    await expect(decideAccountSshAuthorization(actor, { id: row.id, token: "token", decision: "approve" })).resolves.toMatchObject({ status: "approved", unixUser: "deploy", uid: 1001 });
  });
  it("redacts the submitted public key from the Cloud-facing request result", async () => {
    const result = await requestAccountSshAuthorization(actor, { connectionId: authorization.connectionId, cloudAccountId: "cloud", cloudUsername: "cloud", unixUser: "root", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH" });
    expect(result).not.toHaveProperty("publicKey"); expect(result).toHaveProperty("publicKeyFingerprint");
  });
  it("retires the owner's authorization from an expired earlier grant instead of hiding it", async () => {
    const row = { ...authorization, status: "approved" as const, grantId: "old-grant" };
    const saved = { authorizations: [{ ...row }] };
    mocks.read.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [row] }));
    mocks.mutate.mockImplementation((fn: (state: unknown) => unknown) => fn(saved));
    mocks.grant.mockImplementation(async (grantId: string) => grantId === "grant");
    await expect(getAccountSshAuthorization(actor, { id: row.id })).resolves.toMatchObject({ id: row.id, status: "revoked" });
    expect(mocks.manage).toHaveBeenCalledWith(actor.cloudPanel, expect.objectContaining({ action: "revoke", authorizationId: row.id, targetUnixUser: "root", expectedActorId: "actor" }));
    expect(saved.authorizations[0].status).toBe("revoked");
  });
  it("keeps another grant's live authorization and other owners' authorizations hidden", async () => {
    const row = { ...authorization, status: "approved" as const, grantId: "old-grant" };
    mocks.read.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [row] }));
    await expect(getAccountSshAuthorization(actor, { id: row.id })).rejects.toThrow("not found");
    await expect(revokeAccountSshAuthorization(actor, { id: row.id })).rejects.toThrow("not found");
    mocks.grant.mockImplementation(async (grantId: string) => grantId === "grant");
    mocks.read.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [{ ...row, actorId: "someone-else" }] }));
    await expect(getAccountSshAuthorization(actor, { id: row.id })).rejects.toThrow("not found");
    expect(mocks.manage).not.toHaveBeenCalled();
  });
  it("blocks a role downgrade and changed UID when claiming", async () => {
    mocks.consume.mockReturnValue({ authorizationId: authorization.id, actor, command: "id", digest: "digest", targetUnixUser: "root", targetUid: 0, timeoutSeconds: 180, expiresAt: Date.now() + 60_000 });
    mocks.read.mockImplementation((fn: (state: unknown) => unknown) => fn({ authorizations: [{ ...authorization, status: "approved" }] }));
    mocks.decorate.mockResolvedValue({ ...actor.user, panelRole: "manager" });
    await expect(claimAccountSshCommand({ authorizationId: authorization.id, nonce: "n".repeat(43), targetUnixUser: "root", targetUid: 0 })).rejects.toThrow("Super Admin");
    mocks.decorate.mockResolvedValue(actor.user); mocks.manage.mockResolvedValue({ ...target, uid: 1 });
    await expect(claimAccountSshCommand({ authorizationId: authorization.id, nonce: "n".repeat(43), targetUnixUser: "root", targetUid: 0 })).rejects.toThrow("changed");
  });
});
