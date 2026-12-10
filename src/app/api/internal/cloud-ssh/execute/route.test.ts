import { beforeEach, describe, expect, it, vi } from "vitest";

const executeCloudSshCommand = vi.hoisted(() => vi.fn());
vi.mock("@/server/cloud-ssh", () => ({ executeCloudSshCommand }));

import { POST } from "./route";

describe("Cloud SSH loopback endpoint", () => {
  beforeEach(() => vi.clearAllMocks());

  it("accepts the exact loopback forwarding headers added by Next.js", async () => {
    executeCloudSshCommand.mockResolvedValue({ output: "site-22002", exitCode: 0 });
    const response = await POST(
      new Request("http://127.0.0.1:10443/api/internal/cloud-ssh/execute", {
        method: "POST",
        headers: {
          host: "127.0.0.1:10443",
          "x-forwarded-host": "127.0.0.1:10443",
          "x-forwarded-for": "127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          authorizationId: "36f58c46-d784-4eb6-a708-967242026307",
          nonce: "n".repeat(43),
          transportUser: "panelavo-cloud",
        }),
      }) as never,
    );

    expect(response.status).toBe(200);
    expect(executeCloudSshCommand).toHaveBeenCalledOnce();
  });

  it.each([
    { host: "127.0.0.1:10443", forwardedHost: "panel.example", forwardedFor: "127.0.0.1" },
    { host: "panel.example", forwardedHost: "panel.example", forwardedFor: "127.0.0.1" },
    { host: "127.0.0.1:10443", forwardedHost: "127.0.0.1:10443", forwardedFor: "127.0.0.1, 203.0.113.10" },
    { host: "127.0.0.1:10443", forwardedHost: "127.0.0.1:10443", forwardedFor: "203.0.113.10" },
  ])("hides the endpoint from non-loopback forwarding: %#", async ({ host, forwardedHost, forwardedFor }) => {
    const response = await POST(
      new Request("http://127.0.0.1:10443/api/internal/cloud-ssh/execute", {
        method: "POST",
        headers: {
          host,
          "x-forwarded-host": forwardedHost,
          "x-forwarded-for": forwardedFor,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          authorizationId: "36f58c46-d784-4eb6-a708-967242026307",
          nonce: "n".repeat(43),
          transportUser: "panelavo-cloud",
        }),
      }) as never,
    );

    expect(response.status).toBe(404);
    expect(executeCloudSshCommand).not.toHaveBeenCalled();
  });

  it("rejects an invalid body without executing a command", async () => {
    const response = await POST(
      new Request("http://127.0.0.1:10443/api/internal/cloud-ssh/execute", {
        method: "POST",
        headers: {
          host: "127.0.0.1:10443",
          "x-forwarded-host": "127.0.0.1:10443",
          "x-forwarded-for": "::ffff:127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }) as never,
    );

    expect(response.status).toBe(400);
    expect(executeCloudSshCommand).not.toHaveBeenCalled();
  });
});
