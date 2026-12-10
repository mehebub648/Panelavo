import { beforeEach, describe, expect, it, vi } from "vitest";
import SwitchServerPage from "./page";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/server/auth/require-user", () => ({
  requireUserOrRedirect: mocks.requireUser,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Panelavo account server switching", () => {
  it.each(["super-admin", "manager", "admin", "user"])(
    "opens the native dropdown for a signed-in %s",
    async (role) => {
      mocks.requireUser.mockResolvedValue({ user: { panelRole: role } });
      await expect(SwitchServerPage()).rejects.toThrow(
        "redirect:/sites?switchServer=1",
      );
      expect(mocks.requireUser).toHaveBeenCalledWith({
        allowDuringUpdate: true,
      });
    },
  );

  it("requires the current native session before switching", async () => {
    mocks.requireUser.mockRejectedValue(new Error("sign-in required"));
    await expect(SwitchServerPage()).rejects.toThrow("sign-in required");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});
