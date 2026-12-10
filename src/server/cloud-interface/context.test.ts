import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelActor } from "@/server/auth/site-access";

const mocks = vi.hoisted(() => ({ grantActive: true }));

vi.mock("@/server/mcp/oauth", () => ({
  isMcpCloudInterfaceGrantActive: vi.fn(async () => mocks.grantActive),
}));

vi.mock("@/server/sites/panel-self", () => ({
  getPanelPublicDomain: () => "panel.example.com",
}));

import {
  CLOUD_INTERFACE_TICKET_LIFETIME_MS,
  approveCloudInterfaceContext,
  consumeTicket,
  loadContext,
  prepareContext,
} from "./context";

const bindingA = "a".repeat(64);
const bindingB = "b".repeat(64);
const actor = {
  authentication: "mcp",
  credentialId: "grant-cloud",
  user: { id: "user-1", username: "mukut" },
  cloudPanel: {},
} as PanelActor;

function ticketFrom(url: string) {
  return new URL(url).searchParams.get("ticket")!;
}

describe("cloud interface launch context", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "panelavo-cloud-context-"));
    process.env.PANEL_DATA_DIR = directory;
    mocks.grantActive = true;
    vi.useRealTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.PANEL_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
  });

  it("stores only a ticket hash and consumes the launch ticket once", async () => {
    const prepared = await prepareContext(actor, bindingA);
    const ticket = ticketFrom(prepared.launchUrl);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await readFile(join(directory, "cloud-interface.json"), "utf8"))
      .not.toContain(ticket);

    const first = await consumeTicket(ticket);
    expect(first).toMatchObject({
      userId: "user-1",
      username: "mukut",
      grantId: "grant-cloud",
      cloudBinding: bindingA,
    });
    await expect(consumeTicket(ticket)).resolves.toBeNull();
  });

  it("keeps one context identity per live grant and cloud binding", async () => {
    const first = await prepareContext(actor, bindingA.toUpperCase());
    const second = await prepareContext(actor, bindingA);
    const other = await prepareContext(actor, bindingB);

    const firstContext = await consumeTicket(ticketFrom(first.launchUrl));
    const secondContext = await consumeTicket(ticketFrom(second.launchUrl));
    const otherContext = await consumeTicket(ticketFrom(other.launchUrl));
    expect(secondContext?.id).toBe(firstContext?.id);
    expect(firstContext?.cloudBinding).toBe(bindingA);
    expect(otherContext?.id).not.toBe(firstContext?.id);
  });

  it("does not activate a browser context until the user approves it", async () => {
    const prepared = await prepareContext(actor, bindingA);
    const pending = await consumeTicket(ticketFrom(prepared.launchUrl));
    expect(pending?.approvedAt).toBeUndefined();
    await expect(loadContext(pending!.id)).resolves.toBeNull();

    const approved = await approveCloudInterfaceContext(pending!.id);
    expect(approved?.approvedAt).toEqual(expect.any(Number));
    await expect(loadContext(pending!.id)).resolves.toMatchObject({
      id: pending!.id,
      approvedAt: expect.any(Number),
    });
  });

  it("preserves approval and expiry when the same cloud session launches again", async () => {
    const first = await prepareContext(actor, bindingA);
    const pending = await consumeTicket(ticketFrom(first.launchUrl));
    const approved = await approveCloudInterfaceContext(pending!.id);

    const repeated = await prepareContext(actor, bindingA);
    const repeatedContext = await consumeTicket(ticketFrom(repeated.launchUrl));
    expect(repeatedContext).toMatchObject({
      id: approved!.id,
      expiresAt: approved!.expiresAt,
      approvedAt: approved!.approvedAt,
    });

    const replacement = await prepareContext(actor, bindingB);
    const replacementContext = await consumeTicket(
      ticketFrom(replacement.launchUrl),
    );
    expect(replacementContext?.id).not.toBe(approved!.id);
    expect(replacementContext?.approvedAt).toBeUndefined();
  });

  it("rejects expired tickets and expired contexts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-22T00:00:00Z"));
    const prepared = await prepareContext(actor, bindingA);
    vi.advanceTimersByTime(CLOUD_INTERFACE_TICKET_LIFETIME_MS + 1);
    await expect(consumeTicket(ticketFrom(prepared.launchUrl))).resolves.toBeNull();

    vi.useRealTimers();
    const fresh = await prepareContext(actor, bindingA);
    const context = await consumeTicket(ticketFrom(fresh.launchUrl));
    expect(context).not.toBeNull();
    const path = join(directory, "cloud-interface.json");
    const state = JSON.parse(await readFile(path, "utf8"));
    state.contexts[0].expiresAt = Date.now() - 1;
    await writeFile(path, JSON.stringify(state));
    await expect(loadContext(context!.id)).resolves.toBeNull();
  });

  it("requires an active cloud OAuth grant for preparation and consumption", async () => {
    mocks.grantActive = false;
    await expect(prepareContext(actor, bindingA)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    mocks.grantActive = true;
    const prepared = await prepareContext(actor, bindingA);
    mocks.grantActive = false;
    await expect(consumeTicket(ticketFrom(prepared.launchUrl))).resolves.toBeNull();
  });
});
