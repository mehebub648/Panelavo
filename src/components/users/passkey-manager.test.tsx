// @vitest-environment jsdom

import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LoginForm } from "@/components/auth/login-form";
import { PasskeyManager } from "./passkey-manager";

const mocks = vi.hoisted(() => ({
  addPasskey: vi.fn(),
  removePasskey: vi.fn(),
  signInWithPasskey: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("@/lib/passkeys", () => ({
  addPasskey: mocks.addPasskey,
  removePasskey: mocks.removePasskey,
  signInWithPasskey: mocks.signInWithPasskey,
  passkeyErrorMessage: (error: Error) => error.message,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace, refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const phone = {
  id: "phone",
  name: "Phone",
  synced: false,
  createdAt: "2026-12-17T10:00:00.000Z",
};
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

it("asks for the authenticator code only when MFA is on, then lists the passkey", async () => {
  mocks.addPasskey.mockResolvedValue([phone]);
  render(
    <PasskeyManager
      initialPasskeys={[]}
      mfaEnabled
      address="panel.example"
      available
    />,
  );
  const submit = screen.getByRole("button", { name: "Add passkey" });
  fireEvent.change(screen.getByLabelText("Passkey name"), {
    target: { value: "Phone" },
  });
  fireEvent.change(screen.getByLabelText("Current password"), {
    target: { value: "secret" },
  });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Current authenticator code"), {
    target: { value: "123456" },
  });
  fireEvent.click(submit);
  expect(await screen.findByText("Phone")).toBeInTheDocument();
  expect(mocks.addPasskey).toHaveBeenCalledWith({
    name: "Phone",
    currentPassword: "secret",
    code: "123456",
  });
  expect(screen.getByLabelText("Current password")).toHaveValue("");
});

it("confirms a removal and explains passkeys of an earlier address", async () => {
  mocks.removePasskey.mockResolvedValue([]);
  render(
    <PasskeyManager
      initialPasskeys={[{ ...phone, otherAddress: "old.example" }]}
      mfaEnabled={false}
      address="panel.example"
      available={false}
    />,
  );
  expect(screen.getByText(/Made for old\.example/)).toBeInTheDocument();
  expect(
    screen.getByText(/Open the panel at https:\/\/panel\.example/),
  ).toBeInTheDocument();
  expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Remove Phone" }));
  expect(mocks.removePasskey).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove passkey" }));
  await waitFor(() =>
    expect(screen.queryByText("Phone")).not.toBeInTheDocument(),
  );
});

it("signs in from the login page and hides the button where passkeys cannot work", async () => {
  mocks.signInWithPasskey
    .mockRejectedValueOnce(new Error("Cancelled."))
    .mockResolvedValueOnce(undefined);
  const view = render(<LoginForm passkeys returnTo="/profile" />);
  const button = screen.getByRole("button", { name: "Sign in with a passkey" });
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("Cancelled.");
  fireEvent.click(button);
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/profile"));
  view.rerender(<LoginForm />);
  expect(
    screen.queryByRole("button", { name: "Sign in with a passkey" }),
  ).not.toBeInTheDocument();
});
