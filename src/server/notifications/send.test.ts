import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transports: { sendMail: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = [];
const createTransport = vi.fn(() => {
  const transport = { sendMail: vi.fn(async () => ({})), close: vi.fn() };
  transports.push(transport);
  return transport;
});
let settings: unknown;

vi.mock("nodemailer", () => ({ default: { createTransport } }));
vi.mock("./store", () => ({ getNotificationSettings: async () => settings }));
type Recorded = { id: string; retryAt?: string; channels: Record<string, unknown> };
const history = {
  recordDelivery: vi.fn(async (input: Record<string, unknown>) => ({ id: "delivery-1", ...input, channels: {} }) as Recorded),
  claimRetry: vi.fn(async (): Promise<unknown> => null),
  updateDelivery: vi.fn(async (_id: string, _outcome: unknown, retryAt?: string) => ({ id: "delivery-1", retryAt, channels: {} })),
  pendingRetries: vi.fn(async (): Promise<unknown[]> => []),
};
vi.mock("./history", () => history);

function smtpSettings(host: string) {
  return {
    smtp: { enabled: true, host, port: 587, secure: false, username: "u", password: "p", from: "a@x.test", to: "b@x.test" },
    webhook: { enabled: false, url: "" },
  };
}
const alert = { title: "t", message: "m", severity: "warning" as const, event: "e" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  transports.length = 0;
  createTransport.mockClear();
  for (const mock of Object.values(history)) mock.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("sendNotification SMTP pooling", () => {
  it("reuses one pooled transport for a burst of alerts", async () => {
    settings = smtpSettings("smtp.one.test");
    const { sendNotification } = await import("./send");
    const results = await Promise.all([sendNotification(alert), sendNotification(alert), sendNotification(alert)]);
    expect(results.every((result) => result.email === true)).toBe(true);
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport.mock.calls[0]).toEqual([expect.objectContaining({ pool: true })]);
    expect(transports[0].sendMail).toHaveBeenCalledTimes(3);
  });

  it("replaces the transport when SMTP settings change", async () => {
    settings = smtpSettings("smtp.one.test");
    const { sendNotification } = await import("./send");
    await sendNotification(alert);
    settings = smtpSettings("smtp.two.test");
    await sendNotification(alert);
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(transports[0].close).toHaveBeenCalledTimes(1);
    expect(transports[1].close).not.toHaveBeenCalled();
  });

  it("closes the pooled connection after a quiet period", async () => {
    settings = smtpSettings("smtp.one.test");
    const { sendNotification, SMTP_IDLE_CLOSE_MS } = await import("./send");
    await sendNotification(alert);
    vi.advanceTimersByTime(SMTP_IDLE_CLOSE_MS - 1);
    expect(transports[0].close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(transports[0].close).toHaveBeenCalledTimes(1);
    await sendNotification(alert);
    expect(createTransport).toHaveBeenCalledTimes(2);
  });
});

const workingTransport = createTransport.getMockImplementation()!;
const mailsSent = () =>
  transports.reduce((count, transport) => count + transport.sendMail.mock.calls.length, 0);

// Every transport fails until the test ends: the pooled connection closes
// after a minute idle, so a retry opens a new one.
function failingTransport() {
  createTransport.mockImplementation(() => {
    const transport = {
      sendMail: vi.fn(async () => {
        throw new Error("Invalid login: 535 Authentication failed");
      }),
      close: vi.fn(),
    };
    transports.push(transport);
    return transport;
  });
}

describe("sendNotification alert topics and retries", () => {
  afterEach(() => createTransport.mockImplementation(workingTransport));

  it("sends nothing for a muted topic but always sends tests", async () => {
    settings = { ...smtpSettings("smtp.one.test"), mutedTopics: ["uptime"] };
    const { sendNotification } = await import("./send");
    expect(
      await sendNotification({ ...alert, event: "uptime.down" }),
    ).toMatchObject({ configured: true, muted: true });
    expect(createTransport).not.toHaveBeenCalled();
    expect(history.recordDelivery).not.toHaveBeenCalled();
    expect(
      await sendNotification({ ...alert, event: "notifications.test" }),
    ).toMatchObject({ email: true });
    expect(history.recordDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ event: "notifications.test" }),
      { email: { ok: true } },
    );
  });

  it("records a failure and retries it after 1 and 5 minutes, then stops", async () => {
    settings = smtpSettings("smtp.one.test");
    failingTransport();
    const { sendNotification } = await import("./send");
    expect(await sendNotification(alert)).toMatchObject({ email: false });
    expect(history.recordDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ retryAt: expect.any(String) }),
      { email: { ok: false, error: "Invalid login: 535 Authentication failed" } },
    );

    const failed = (attempts: number) => ({
      id: "delivery-1",
      ...alert,
      occurredAt: "2026-12-11T00:00:00.000Z",
      channels: { email: { status: "failed", attempts, at: "x" } },
    });
    history.claimRetry.mockResolvedValueOnce(failed(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(history.claimRetry).toHaveBeenCalledWith("delivery-1", false);
    expect(mailsSent()).toBe(2);
    expect(history.updateDelivery).toHaveBeenLastCalledWith(
      "delivery-1",
      { email: expect.objectContaining({ ok: false }) },
      expect.any(String),
    );

    history.claimRetry.mockResolvedValueOnce(failed(2));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mailsSent()).toBe(3);
    expect(history.updateDelivery).toHaveBeenLastCalledWith(
      "delivery-1",
      { email: expect.objectContaining({ ok: false }) },
      undefined,
    );
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(history.claimRetry).toHaveBeenCalledTimes(2);
  });

  it("never retries a failed test by itself", async () => {
    settings = smtpSettings("smtp.one.test");
    failingTransport();
    const { sendNotification } = await import("./send");
    await sendNotification({ ...alert, event: "notifications.test" });
    expect(history.recordDelivery).toHaveBeenCalledWith(
      expect.not.objectContaining({ retryAt: expect.anything() }),
      expect.anything(),
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(history.claimRetry).not.toHaveBeenCalled();
  });

  it("retries only channels that failed and are still enabled", async () => {
    settings = {
      smtp: { ...smtpSettings("smtp.one.test").smtp, enabled: false },
      webhook: { enabled: true, url: "https://hooks.example.test/x" },
    };
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const { retryNotification } = await import("./send");
    history.claimRetry.mockResolvedValueOnce({
      id: "delivery-1",
      ...alert,
      occurredAt: "2026-12-11T00:00:00.000Z",
      channels: {
        email: { status: "failed", attempts: 1, at: "x" },
        webhook: { status: "failed", attempts: 1, at: "x" },
      },
    });
    await retryNotification("delivery-1", true);
    expect(history.claimRetry).toHaveBeenCalledWith("delivery-1", true);
    expect(createTransport).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(history.updateDelivery).toHaveBeenCalledWith(
      "delivery-1",
      { webhook: { ok: true } },
      undefined,
    );
    vi.unstubAllGlobals();
  });
});
