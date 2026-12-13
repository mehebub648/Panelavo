// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePolling } from "./use-polling";

let hidden = false;

function setHidden(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("usePolling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("backs off up to the maximum interval", async () => {
    const poll = vi.fn();
    renderHook(() =>
      usePolling(poll, true, {
        intervalMs: 1000,
        maxIntervalMs: 3000,
        backoff: 2,
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(poll).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(poll).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(poll).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(poll).toHaveBeenCalledTimes(4);
  });

  it("returns to the base interval after a poll that saw activity", async () => {
    let active = false;
    const poll = vi.fn(() => active);
    renderHook(() =>
      usePolling(poll, true, {
        intervalMs: 1000,
        maxIntervalMs: 8000,
        backoff: 2,
      }),
    );
    // Quiet polls at 1s, then +2s, then +4s.
    await act(() => vi.advanceTimersByTimeAsync(7000));
    expect(poll).toHaveBeenCalledTimes(3);
    active = true;
    await act(() => vi.advanceTimersByTimeAsync(8000));
    expect(poll).toHaveBeenCalledTimes(4);
    // The active poll resets the delay to 1s.
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(poll).toHaveBeenCalledTimes(5);
  });

  it("never overlaps a slow poll", async () => {
    let finish!: () => void;
    const poll = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    renderHook(() => usePolling(poll, true, { intervalMs: 1000 }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(poll).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("pauses while hidden and polls once when visible again", async () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, true, { intervalMs: 1000 }));
    act(() => setHidden(true));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(poll).not.toHaveBeenCalled();
    await act(async () => setHidden(false));
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("stops when disabled or unmounted", async () => {
    const poll = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ enabled }) => usePolling(poll, enabled, { intervalMs: 1000 }),
      { initialProps: { enabled: true } },
    );
    await act(() => vi.advanceTimersByTimeAsync(1000));
    rerender({ enabled: false });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(poll).toHaveBeenCalledTimes(1);
    rerender({ enabled: true });
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(poll).toHaveBeenCalledTimes(1);
  });
});
