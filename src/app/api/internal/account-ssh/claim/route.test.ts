import { beforeEach, describe, expect, it, vi } from "vitest";
const claim = vi.hoisted(() => vi.fn());
vi.mock("@/server/account-ssh", () => ({ claimAccountSshCommand: claim }));
import { POST } from "./route";

const body = { authorizationId: "36f58c46-d784-4eb6-a708-967242026307", nonce: "n".repeat(43), targetUnixUser: "root", targetUid: 0 };
function request(headers: Record<string, string>, value: unknown = body) {
  return new Request("http://127.0.0.1:10443/api/internal/account-ssh/claim", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(value) }) as never;
}
describe("Unix account SSH loopback claim", () => {
  beforeEach(() => vi.clearAllMocks());
  it("accepts only the exact loopback path and forwards the claimed UID", async () => {
    claim.mockResolvedValue({ command: "id", targetUid: 0 });
    const response = await POST(request({ host: "127.0.0.1:10443", "x-forwarded-host": "127.0.0.1:10443", "x-forwarded-for": "127.0.0.1" }));
    expect(response.status).toBe(200); expect(claim).toHaveBeenCalledWith(body);
  });
  it.each([
    { host: "panel.example", "x-forwarded-host": "panel.example", "x-forwarded-for": "127.0.0.1" },
    { host: "127.0.0.1:10443", "x-forwarded-host": "panel.example", "x-forwarded-for": "127.0.0.1" },
    { host: "127.0.0.1:10443", "x-forwarded-host": "127.0.0.1:10443", "x-forwarded-for": "203.0.113.8" },
  ])("hides the claim endpoint from non-loopback forwarding", async (headers) => {
    expect((await POST(request(headers))).status).toBe(404); expect(claim).not.toHaveBeenCalled();
  });
  it("rejects extra or malformed identity fields", async () => {
    expect((await POST(request({ host: "127.0.0.1:10443" }, { ...body, targetUid: "0", extra: true }))).status).toBe(400);
    expect(claim).not.toHaveBeenCalled();
  });
});
