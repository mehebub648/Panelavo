"use client";

import React, { useState } from "react";
import { KeyRound, LoaderCircle, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addPasskey, passkeyErrorMessage, removePasskey } from "@/lib/passkeys";
import type { PublicPasskey } from "@/server/auth/passkeys";

export function PasskeyManager({
  initialPasskeys,
  mfaEnabled,
  address,
  available,
}: {
  initialPasskeys: PublicPasskey[];
  mfaEnabled: boolean;
  /** The panel domain passkeys are bound to, if it has one. */
  address?: string;
  /** Whether the panel is open on that address now. */
  available: boolean;
}) {
  const [passkeys, setPasskeys] = useState(initialPasskeys);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [code, setCode] = useState("");

  async function add(event: React.FormEvent) {
    event.preventDefault();
    setBusy("add");
    try {
      setPasskeys(await addPasskey({ currentPassword, code, name }));
      setName("");
      setCurrentPassword("");
      toast.success("Passkey added. You can sign in with it now.");
    } catch (error) {
      toast.error(passkeyErrorMessage(error));
    } finally {
      // A code works for a short time only; the next passkey needs a new one.
      setCode("");
      setBusy(null);
    }
  }

  async function remove(id: string) {
    setBusy(id);
    try {
      setPasskeys(await removePasskey(id));
      toast.success("Passkey removed. It can no longer sign in.");
    } catch (error) {
      toast.error(passkeyErrorMessage(error));
    } finally {
      setRemoving(null);
      setBusy(null);
    }
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-white/40 bg-white/60 shadow-card backdrop-blur-md">
      <div className="border-b border-slate-200/50 bg-slate-50/40 px-5 py-4 sm:px-6">
        <h3 className="flex items-center gap-2 font-bold">
          <KeyRound className="h-4 w-4 text-panel-600" /> Passkeys
        </h3>
        <p className="mt-0.5 text-sm text-slate-500">
          Sign in with your fingerprint, face, device PIN or security key
          instead of your password and code. Add one for each device you use.
        </p>
      </div>
      {passkeys.length > 0 && (
        <ul className="divide-y divide-slate-100 border-b border-slate-100">
          {passkeys.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-4 text-sm sm:px-6"
            >
              <div className="min-w-0">
                <p className="break-words font-medium text-slate-700">
                  {item.name}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  Added {new Date(item.createdAt).toLocaleDateString()} ·{" "}
                  {item.lastUsedAt
                    ? `Last used ${new Date(item.lastUsedAt).toLocaleString()}`
                    : "Not used yet"}
                  {item.synced && " · Synced between your devices"}
                </p>
                {item.otherAddress && (
                  <p className="mt-1 text-xs text-amber-700">
                    Made for {item.otherAddress}, so it no longer works. Remove
                    it and add a new one.
                  </p>
                )}
              </div>
              {removing === item.id ? (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    disabled={busy !== null}
                    onClick={() => remove(item.id)}
                  >
                    {busy === item.id && (
                      <LoaderCircle className="h-4 w-4 animate-spin" />
                    )}
                    Remove passkey
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => setRemoving(null)}
                  >
                    Keep
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${item.name}`}
                  disabled={busy !== null}
                  onClick={() => setRemoving(item.id)}
                >
                  <Trash2 className="h-4 w-4" /> Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="p-5 sm:p-6">
        {available ? (
          <form onSubmit={add} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="passkey-name">Passkey name</Label>
                <Input
                  id="passkey-name"
                  value={name}
                  maxLength={60}
                  placeholder="For example, Work laptop"
                  onChange={(event) => setName(event.target.value)}
                  className="mt-1.5"
                  required
                />
              </div>
              <div>
                <Label htmlFor="passkey-password">Current password</Label>
                <Input
                  id="passkey-password"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  className="mt-1.5"
                  required
                />
              </div>
              {mfaEnabled && (
                <div>
                  <Label htmlFor="passkey-code">
                    Current authenticator code
                  </Label>
                  <Input
                    id="passkey-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={code}
                    onChange={(event) =>
                      setCode(event.target.value.replace(/\D/g, ""))
                    }
                    className="mt-1.5"
                    required
                  />
                </div>
              )}
            </div>
            <Button
              type="submit"
              disabled={
                busy !== null ||
                !name.trim() ||
                !currentPassword ||
                (mfaEnabled && code.length !== 6)
              }
            >
              {busy === "add" && (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              )}
              Add passkey
            </Button>
          </form>
        ) : (
          <p className="text-sm text-slate-600">
            {address
              ? `Open the panel at https://${address} to add a passkey.`
              : "Set up the panel's HTTPS address to use passkeys."}
          </p>
        )}
        <p className="mt-4 text-xs leading-5 text-slate-500">
          {address && (
            <>
              Passkeys work only on {address}. If the panel moves to another
              domain, sign in with your password and add them again.{" "}
            </>
          )}
          Changing your password keeps your passkeys, so remove any you do not
          recognise.
        </p>
      </div>
    </section>
  );
}
