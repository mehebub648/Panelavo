import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notify = vi.hoisted(() => vi.fn(async () => ({ configured: true })));
vi.mock("@/server/notifications/send", () => ({ sendNotification: notify }));

import {
  MAX_SIGN_IN_ALERTS,
  SIGN_IN_ALERT_WINDOW_MS,
  clearSignInAlertsForTests,
  reportBlockedSignIn,
} from "./sign-in-alerts";

describe("blocked sign-in alerts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    notify.mockClear();
    clearSignInAlertsForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("alerts once per address and stage in each window", () => {
    for (let attempt = 0; attempt < 5; attempt++)
      reportBlockedSignIn("203.0.113.7", "password");
    reportBlockedSignIn("203.0.113.7", "two-factor");
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        event: "security.sign-in.password-blocked",
        message: expect.stringContaining("from 203.0.113.7"),
      }),
    );
    expect(notify).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ event: "security.sign-in.two-factor-blocked" }),
    );

    vi.advanceTimersByTime(SIGN_IN_ALERT_WINDOW_MS);
    reportBlockedSignIn("203.0.113.7", "password");
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("caps alerts from many addresses", () => {
    for (let index = 0; index < MAX_SIGN_IN_ALERTS + 5; index++)
      reportBlockedSignIn(`198.51.100.${index}`, "password");
    expect(notify).toHaveBeenCalledTimes(MAX_SIGN_IN_ALERTS);
  });

  it("names an unknown address plainly", () => {
    reportBlockedSignIn("local", "password");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("from an unknown address"),
      }),
    );
  });
});
