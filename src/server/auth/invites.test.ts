import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvite,
  createInviteToken,
  listInvitations,
  redeemInviteToken,
  resetInvitationQueueForTests,
  revokeInvitation,
  verifyInviteToken,
} from "./invites";

const payload = {
  username: "jane.doe",
  email: "jane@example.com",
  firstName: "Jane",
  lastName: "Doe",
  role: "admin" as const,
  sites: ["example.com"],
  timezone: "Europe/Berlin",
  invitedBy: "admin",
};

describe("invite tokens", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-invitations-"));
    process.env.PANEL_DATA_DIR = directory;
    process.env.SESSION_SECRET = "test-secret-test-secret-test-secret!";
    resetInvitationQueueForTests();
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.PANEL_DATA_DIR;
    delete process.env.SESSION_SECRET;
    await rm(directory, { recursive: true, force: true });
  });

  it("round-trips a registered signed payload without storing its secret", async () => {
    const token = await createInviteToken(payload);
    const verified = await verifyInviteToken(token);
    expect(verified).toMatchObject(payload);
    expect(verified!.exp - verified!.iat).toBe(24 * 60 * 60);

    const stored = await readFile(
      join(directory, "user-invitations.json"),
      "utf8",
    );
    expect(stored).not.toContain(verified!.invitationSecret);
    expect(stored).not.toContain(token);
  });

  it("rejects tampered, expired, and differently signed tokens", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-01T00:00:00Z"));
    const token = await createInviteToken(payload);
    const [head, claims, signature] = token.split(".");
    const verified = await verifyInviteToken(token);
    const forged = Buffer.from(
      JSON.stringify({ ...verified, role: "super-admin", exp: 9999999999 }),
    ).toString("base64url");
    await expect(
      verifyInviteToken(`${head}.${forged}.${signature}`),
    ).resolves.toBeNull();
    await expect(
      verifyInviteToken(`${head}.${claims}.AAAA`),
    ).resolves.toBeNull();
    await expect(verifyInviteToken("garbage")).resolves.toBeNull();

    vi.setSystemTime(new Date("2026-07-02T00:00:01Z"));
    await expect(verifyInviteToken(token)).resolves.toBeNull();
    vi.setSystemTime(new Date("2026-07-01T00:00:00Z"));
    process.env.SESSION_SECRET = "different-secret-different-secret-!!";
    await expect(verifyInviteToken(token)).resolves.toBeNull();
  });

  it("allows exactly one of two concurrent redemptions", async () => {
    const token = await createInviteToken(payload);
    let calls = 0;
    const redeem = () =>
      redeemInviteToken(token, async () => {
        calls += 1;
        return "created";
      });

    const results = await Promise.allSettled([redeem(), redeem()]);

    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(results.filter((item) => item.status === "rejected")).toHaveLength(
      1,
    );
    expect(calls).toBe(1);
    await expect(verifyInviteToken(token)).resolves.toBeNull();
  });

  it("revokes one pending invitation without affecting another", async () => {
    const first = await createInvite(payload);
    const second = await createInvite({ ...payload, username: "other" });

    await revokeInvitation(first.invitation.id);

    await expect(verifyInviteToken(first.token)).resolves.toBeNull();
    await expect(verifyInviteToken(second.token)).resolves.toMatchObject({
      username: "other",
    });
    await expect(listInvitations()).resolves.toEqual([second.invitation]);
  });

  it("returns a failed redemption to pending state", async () => {
    const token = await createInviteToken(payload);
    await expect(
      redeemInviteToken(token, async () => {
        throw new Error("CloudPanel unavailable");
      }),
    ).rejects.toThrow("CloudPanel unavailable");
    await expect(verifyInviteToken(token)).resolves.toMatchObject(payload);
  });
});
