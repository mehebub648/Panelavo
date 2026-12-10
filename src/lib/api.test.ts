import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch } from "./api";

function respond(body: unknown, status = 200) {
  return { status, json: async () => body } as Response;
}

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe("apiFetch", () => {
  it("sends JSON bodies and returns the envelope's data", async () => {
    vi.mocked(fetch).mockResolvedValue(respond({ success: true, data: { saved: true } }));
    await expect(apiFetch("/api/thing", { method: "PUT", body: { a: 1 } })).resolves.toEqual({ saved: true });
    expect(fetch).toHaveBeenCalledWith("/api/thing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    });
  });

  it("defaults to GET without a body and POST with one", async () => {
    vi.mocked(fetch).mockResolvedValue(respond({ success: true, data: null }));
    await apiFetch("/api/a");
    await apiFetch("/api/b", { body: {} });
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
  });

  it("throws the server's message and code", async () => {
    vi.mocked(fetch).mockResolvedValue(
      respond({ success: false, error: { code: "FORBIDDEN", message: "No access." } }, 403),
    );
    const error = await apiFetch("/api/x", { errorMessage: "Fallback." }).catch((reason) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: "No access.", code: "FORBIDDEN", status: 403, outcomeUnknown: false });
  });

  it("marks unreachable and unreadable responses as unknown outcomes", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(apiFetch("/api/x")).rejects.toMatchObject({ outcomeUnknown: true });
    vi.mocked(fetch).mockResolvedValueOnce({ status: 504, json: async () => { throw new SyntaxError("<html>"); } } as unknown as Response);
    await expect(apiFetch("/api/x", { errorMessage: "Backup failed." })).rejects.toMatchObject({
      message: "Backup failed.",
      status: 504,
      outcomeUnknown: true,
    });
  });

  it("uses status messages for responses without the envelope", async () => {
    vi.mocked(fetch).mockResolvedValue({ status: 413, json: async () => ({}) } as Response);
    await expect(apiFetch("/api/upload", { body: {}, statusMessages: { 413: "Too large." } })).rejects.toMatchObject({
      message: "Too large.",
      status: 413,
    });
  });

  it("rethrows aborts unchanged", async () => {
    const controller = new AbortController();
    controller.abort();
    const abort = new DOMException("Aborted", "AbortError");
    vi.mocked(fetch).mockRejectedValue(abort);
    await expect(apiFetch("/api/x", { signal: controller.signal })).rejects.toBe(abort);
  });

  it("sends an expired session to the login page", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    vi.mocked(fetch).mockResolvedValue(
      respond({ success: false, error: { code: "SESSION_EXPIRED", message: "Sign in again." } }, 401),
    );
    await expect(apiFetch("/api/x")).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(assign).toHaveBeenCalledWith("/login?reason=session-expired");
  });
});
