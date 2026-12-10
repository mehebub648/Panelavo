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
