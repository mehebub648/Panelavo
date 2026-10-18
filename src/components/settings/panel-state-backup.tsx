"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function PanelStateBackup() {
  const [password, setPassword] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function download(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      if (passphrase !== confirmation)
        throw new Error("The recovery passphrases do not match.");
      const response = await fetch("/api/panel-state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword: password, passphrase }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error?.message || "Recovery export failed.");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "panelavo-recovery.enc";
      anchor.click();
      URL.revokeObjectURL(url);
      setPassword("");
      setPassphrase("");
      setConfirmation("");
      setMessage(
        "Recovery bundle downloaded. Store it off this server and keep the passphrase separately.",
      );
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Recovery export failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="rounded-2xl border bg-white p-5" id="panel-recovery">
      <h3 className="font-bold">Panel recovery</h3>
      <p className="mt-2 text-sm text-slate-600">
        Download encrypted panel settings, site mappings, backup schedules,
        integration settings and their encryption keys. Website files,
        databases, CloudPanel accounts and active sign-ins are separate.
      </p>
      <form onSubmit={download} className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="text-sm font-medium">
          Current account password
          <Input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            disabled={busy}
          />
        </label>
        <label className="text-sm font-medium">
          Recovery passphrase (at least 16 characters)
          <Input
            type="password"
            autoComplete="new-password"
            minLength={16}
            maxLength={512}
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            required
            disabled={busy}
          />
        </label>
        <label className="text-sm font-medium">
          Confirm recovery passphrase
          <Input
            type="password"
            autoComplete="new-password"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            required
            disabled={busy}
          />
        </label>
        <Button disabled={busy} type="submit">
          {busy ? "Preparing…" : "Download encrypted recovery bundle"}
        </Button>
      </form>
      {message && (
        <p role="status" className="mt-3 text-sm">
          {message}
        </p>
      )}
      <details className="mt-4 text-sm text-slate-600">
        <summary className="cursor-pointer font-medium">
          How recovery works
        </summary>
        <p className="mt-2">
          Restore offline as the panel site user into a fresh, stopped
          installation of the same version using
          scripts/restore-panel-state.mjs. The tool verifies the bundle before
          writing and refuses existing panel state. Keep .env.local with its
          encrypted settings. Sign in again, reconnect AI/Fleet connections, and
          review then enable schedules. Restore CloudPanel and website backups
          separately before using their mappings.
        </p>
      </details>
    </section>
  );
}
