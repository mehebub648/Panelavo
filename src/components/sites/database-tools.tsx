"use client";

import { useState, type FormEvent } from "react";
import { KeyRound, LoaderCircle, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CopyValue } from "@/components/ui/copy-value";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { apiFetch } from "@/lib/api";

function failure(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** A .sql or .sql.gz path in the site home, as the bridge accepts it. */
export function validDumpPath(path: string) {
  const parts = path
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/");
  return (
    /\.sql(\.gz)?$/i.test(parts.at(-1) ?? "") &&
    parts.every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/**
 * Loads a .sql or .sql.gz file from the site home into a database. The
 * server backs the database up first and runs the SQL as the database's own
 * user.
 */
export function DatabaseImportDialog({
  endpoint,
  database,
  onClose,
  onImported,
}: {
  endpoint: string;
  database: string;
  onClose: () => void;
  onImported: () => void;
}) {
  const [path, setPath] = useState("htdocs/");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = validDumpPath(path) && confirmation === database;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      const result = await apiFetch<{ backupId?: string }>(endpoint, {
        body: {
          action: "import",
          name: database,
          path: path.trim().replace(/^\/+|\/+$/g, ""),
        },
        errorMessage: "The import failed.",
      });
      toast.success(`Imported into ${database}`, {
        description: result.backupId
          ? `Backup ${result.backupId} holds the database as it was before.`
          : undefined,
      });
      onImported();
      onClose();
    } catch (reason) {
      setError(failure(reason, "The import failed."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={`Import into ${database}`}
      description="Load a .sql or .sql.gz dump that is already on the server."
      size="lg"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="database-import-form"
            variant="danger"
            disabled={busy || !ready}
          >
            {busy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <Upload className="h-4 w-4" />
            )}
            {busy ? "Importing…" : "Import"}
          </Button>
        </>
      }
    >
      <form
        id="database-import-form"
        className="space-y-5"
        onSubmit={(event) => void submit(event)}
      >
        <div>
          <Label htmlFor="database-import-path">Dump file</Label>
          <Input
            id="database-import-path"
            value={path}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
            onChange={(event) => setPath(event.target.value)}
          />
          <p className="mt-1.5 text-xs text-slate-500">
            A path in the site&apos;s home folder. Upload the file with Files
            first, for example to htdocs/dump.sql.gz.
          </p>
        </div>
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>
            Panelavo backs up this database first, so Backups can undo the
            import.
          </li>
          <li>
            The SQL runs as the database&apos;s own user, so it can change only
            this database.
          </li>
          <li>A typical dump drops and recreates each table it contains.</li>
        </ul>
        <div>
          <Label htmlFor="database-import-confirmation">
            Type <strong>{database}</strong> to continue
          </Label>
          <Input
            id="database-import-confirmation"
            value={confirmation}
            autoComplete="off"
            onChange={(event) => setConfirmation(event.target.value)}
          />
        </div>
        {error && (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
          >
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/**
 * Gives a database user a new random password and shows it once. The old
 * password stops working at once.
 */
export function DatabasePasswordDialog({
  endpoint,
  database,
  users,
  onClose,
}: {
  endpoint: string;
  database: string;
  users: string[];
  onClose: () => void;
}) {
  const [user, setUser] = useState(users[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [password, setPassword] = useState<string | null>(null);

  async function rotate() {
    setBusy(true);
    setError("");
    try {
      const result = await apiFetch<{ password: string }>(endpoint, {
        body: { action: "rotate-password", name: database, user },
        errorMessage: "The password could not be changed.",
      });
      setPassword(result.password);
    } catch (reason) {
      setError(failure(reason, "The password could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  if (password)
    return (
      <Dialog
        title="New database password"
        description={`For ${user} on ${database}. It is shown only this once.`}
        onClose={onClose}
        footer={<Button onClick={onClose}>Done</Button>}
      >
        <CopyValue value={password}>
          <code
            aria-label="New password"
            className="block break-all rounded-lg bg-slate-950 p-3 font-mono text-sm text-slate-100"
          >
            {password}
          </code>
        </CopyValue>
        <p className="mt-4 text-sm text-amber-800">
          The old password no longer works. Update your application now, for
          example DB_PASSWORD in its .env file.
        </p>
      </Dialog>
    );

  return (
    <Dialog
      title={`Change a password for ${database}`}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy || !user}
            onClick={() => void rotate()}
          >
            {busy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <KeyRound className="h-4 w-4" />
            )}
            Set a new password
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {users.length > 1 && (
          <div>
            <Label htmlFor="database-password-user">Database user</Label>
            <Select
              id="database-password-user"
              value={user}
              onChange={(event) => setUser(event.target.value)}
            >
              {users.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </Select>
          </div>
        )}
        <p className="text-sm text-slate-600">
          Panelavo sets a new random password for <strong>{user}</strong> and
          shows it once. The current password stops working at once, so the
          application cannot reach the database until you update its
          configuration.
        </p>
        {error && (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
          >
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
