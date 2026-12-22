/** The switch asks again when the website will be offline for longer. */
export const LONG_DOWNTIME_SECONDS = 120;

/** What a website's mark in the root service means, for lists and pages. */
export function describeMove(
  move: { side: "in" | "out"; state: string } | null | undefined,
) {
  if (!move) return null;
  if (move.side === "in")
    return {
      label: "Moving here",
      detail:
        "This is the copy of a website that is moving here. It starts when a Super Admin switches it under Receive a website, and cannot be changed before.",
    };
  if (move.state === "moved")
    return {
      label: "Moved away",
      detail:
        "This website runs on another server now. Its old copy is stopped here and cannot be changed. Visitors who still arrive here are forwarded.",
    };
  return {
    label: "Moving",
    detail:
      "This website is being switched to another server. It is offline for a moment and cannot be changed.",
  };
}

/** "40 seconds", "3 minutes": how long a website was or will be offline. */
export function formatSeconds(seconds: number) {
  if (seconds < 90) {
    const value = Math.max(1, Math.round(seconds));
    return `${value} second${value === 1 ? "" : "s"}`;
  }
  const minutes = Math.round(seconds / 60);
  return `${minutes} minutes`;
}
