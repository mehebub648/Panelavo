import { randomUUID } from "node:crypto";
import { jsonStore } from "@/server/storage/json-store";
import type { PanelActor } from "@/server/auth/site-access";

// A readable record of what happened on this server's websites: a file
// uploaded, a domain added, a certificate issued, a command run. It is
// separate from the tamper-evident audit log: short lines for people, kept
// 90 days, and read by Panelavo Cloud's 10-minute sync. Values that are
// secrets (passwords, file contents, environment values) are never stored;
// commands are kept with recognisable secrets masked.

export const ACTIVITY_KINDS = [
  "websites",
  "files",
  "domains",
  "ssl",
  "terminal",
  "ssh",
  "git",
  "deploy",
  "backups",
  "databases",
  "cron",
  "security",
  "env",
  "server",
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export type ActivityEntry = {
  seq: number;
  id: string;
  at: string;
  kind: ActivityKind;
  /** Machine name, such as `file-manager.upload`. */
  action: string;
  summary: string;
  /** The website, or null for server-wide activity (Super Admins only). */
  site: string | null;
  actor: string | null;
  channel: "browser" | "api" | "ai" | "system";
  result: "success" | "failure";
  command?: string;
  error?: string;
};

export type ActivityDescription = {
  kind: ActivityKind;
  action: string;
  summary: string;
  command?: string;
};

const KEEP_MS = 90 * 86_400_000;
const MAX_ENTRIES = 3000;
const MAX_TEXT = 300;
const MAX_COMMAND = 2000;

type Store = { seq: number; entries: ActivityEntry[] };

const store = jsonStore<Store>(
  "site-activity.json",
  () => ({ seq: 0, entries: [] }),
  (value) => {
    const raw = value as Partial<Store> | null;
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.filter(
          (item): item is ActivityEntry =>
            !!item &&
            Number.isSafeInteger(item.seq) &&
            typeof item.summary === "string",
        )
      : [];
    const seq = Number.isSafeInteger(raw?.seq) ? (raw!.seq as number) : 0;
    return { seq: Math.max(seq, ...entries.map((item) => item.seq)), entries };
  },
);

const text = (value: unknown, max = MAX_TEXT) =>
  typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max)
    : "";

/** Masks values that look like secrets in a command or URL, keeping the rest readable. */
export function maskSecrets(value: string) {
  return value
    .replace(/(\w+:\/\/[^\s:/@]+:)[^\s@/]+@/g, "$1***@")
    .replace(
      /((?:^|[\s;&|])(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:PASSWORD|PASSWD|PASS|PWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*=)("[^"]*"|'[^']*'|\S+)/gi,
      "$1***",
    )
    .replace(
      /(--?(?:password|passwd|pass|secret|token|api-?key|access-?key|auth)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi,
      "$1***",
    )
    .replace(/(\bmysql(?:dump|admin)?\b[^\n;|&]*?\s-p)(?!\s)(\S+)/gi, "$1***")
    .replace(/(authorization:\s*(?:bearer|basic|token)\s+)[^\s"']+/gi, "$1***")
    .replace(/\b(sk|pk|ghp|gho|github_pat|glpat|xox[abpr])[-_][A-Za-z0-9_-]{12,}/g, "$1-***");
}

const command = (value: unknown) =>
  typeof value === "string" ? maskSecrets(value).slice(0, MAX_COMMAND) : undefined;

const filePath = (folder: unknown, name?: unknown) => {
  const base = text(folder, 512).replace(/\/+$/, "") || "";
  const leaf = text(name, 255);
  return leaf ? `${base}/${leaf}` : base || "/";
};

// Actions that only read; they are not activity.
const READ_ACTIONS = new Set([
  "list",
  "read",
  "diff",
  "status",
  "history",
  "fetch",
  "preview",
  "inspect",
  "check",
  "get",
]);

const SECTION_KINDS: Record<string, ActivityKind> = {
  settings: "websites",
  domains: "domains",
  actions: "deploy",
  vhost: "websites",
  databases: "databases",
  certificates: "ssl",
  security: "security",
  users: "security",
  "file-manager": "files",
  git: "git",
  env: "env",
  terminal: "terminal",
  backups: "backups",
  "cron-jobs": "cron",
  logs: "websites",
};

/** One line for a website tool change, or null when the action only reads. */
export function describeSiteOperation(
  section: string,
  input: unknown,
): ActivityDescription | null {
  const op = (input && typeof input === "object" ? input : {}) as Record<
    string,
    unknown
  >;
  const action = text(op.action, 60);
  if (!action || READ_ACTIONS.has(action)) return null;
  const kind = SECTION_KINDS[section] ?? "websites";
  const done = (summary: string, extra: Partial<ActivityDescription> = {}) => ({
    kind,
    action: `${section}.${action}`,
    summary: summary.slice(0, MAX_TEXT),
    ...extra,
  });
  const name = text(op.name);
  switch (section) {
    case "file-manager": {
      const target = filePath(op.path, op.name);
      const files: Record<string, string> = {
        upload: `Uploaded ${target}`,
        "new-file": `Created file ${target}`,
        "new-folder": `Created folder ${target}`,
        "save-file": `Edited ${target}`,
        rename: `Renamed ${target} to ${text(op.newName)}`,
        duplicate: `Duplicated ${target}`,
        chmod: `Changed permissions of ${target} to ${text(op.mode, 8)}`,
        compress: `Compressed ${target} into ${text(op.archiveName)}`,
        extract: `Extracted ${target} to ${filePath(op.extractTo)}`,
        delete: `Deleted ${target}`,
        paste: `${op.mode === "cut" ? "Moved" : "Copied"} ${text(op.source, 512)} to ${filePath(op.path)}`,
      };
      return done(files[action] ?? `File Manager: ${action} ${target}`);
    }
    case "terminal":
      return done(
        `Ran a command${op.cwd ? ` in ${text(op.cwd, 512)}` : ""}`,
        { command: command(op.command) },
      );
    case "certificates":
      if (action === "lets-encrypt")
        return done(
          `Requested a Let's Encrypt certificate${op.subjectAlternativeName ? ` for ${text(op.subjectAlternativeName)}` : ""}`,
        );
      if (action === "set-default")
        return done(`Activated certificate ${text(op.id, 80)}`);
      return done(`Certificates: ${action}`);
    case "databases": {
      const databases: Record<string, string> = {
        add: `Created database ${name}${op.username ? ` with user ${text(op.username)}` : ""}`,
        delete: `Deleted database ${name}`,
        import: `Imported ${text(op.path, 512)} into ${name}`,
        "rotate-password": `Changed the password of database user ${text(op.username) || name}`,
        "exposure-create": `Opened public access to database ${name}`,
        "exposure-update": `Changed public access to database ${name}`,
        "exposure-delete": `Closed public access to database ${name}`,
      };
      return done(databases[action] ?? `Databases: ${action} ${name}`.trim());
    }
    case "security": {
      const value = text(op.value, 200);
      const security: Record<string, string> = {
        "add-ip": `Blocked IP ${value}`,
        "delete-ip": `Unblocked IP ${value}`,
        "add-bot": `Blocked bot ${value}`,
        "delete-bot": `Unblocked bot ${value}`,
        "basic-auth": `Turned password protection ${op.active ? "on" : "off"}`,
        cloudflare: `Turned Cloudflare-only access ${op.enabled ? "on" : "off"}`,
      };
      return done(security[action] ?? `Security: ${action}`);
    }
    case "users": {
      const user = text(op.username, 64);
      const users: Record<string, string> = {
        "add-ssh": `Added SSH user ${user}`,
        "delete-ssh": `Deleted SSH user ${user}`,
        "add-ftp": `Added FTP user ${user}`,
        "delete-ftp": `Deleted FTP user ${user}`,
        "generate-keypair": "Generated an SSH key pair",
      };
      return done(users[action] ?? `Users: ${action} ${user}`.trim());
    }
    case "git": {
      const branch = text(op.branch, 200);
      const git: Record<string, string> = {
        clone: `Cloned ${maskSecrets(text(op.url, 500))}${branch ? ` (${branch})` : ""}`,
        init: "Created a Git repository",
        "set-remote": `Set the Git remote to ${maskSecrets(text(op.url, 500))}`,
        pull: `Pulled${branch ? ` ${branch}` : " the latest changes"}`,
        push: `Pushed${branch ? ` ${branch}` : ""}`,
        checkout: `Checked out ${branch}`,
        "create-branch": `Created branch ${branch}`,
        merge: `Merged ${branch}`,
        commit: `Committed${op.message ? `: ${text(op.message, 200)}` : ""}`,
        discard: `Discarded changes to ${text(op.path, 512)}`,
        "discard-all": "Discarded all uncommitted changes",
      };
      return done(git[action] ?? `Git: ${action}${branch ? ` ${branch}` : ""}`);
    }
    case "actions":
      if (action === "run")
        return done(
          `Ran ${text(op.command, 80)}${op.name ? ` (${text(op.name, 120)})` : ""}`,
          op.script ? { command: command(op.script) } : {},
        );
      if (action === "deploy") return done(`Deployed (${text(op.plan, 40)})`);
      if (action === "fix") return done(`Applied fix: ${text(op.fix, 80)}`);
      return done(`Operations: ${action}`);
    case "env":
      if (action === "save") return done(`Saved ${text(op.file, 40) || ".env"}`);
      if (action === "upsert") return done(`Set environment variable ${text(op.key, 128)}`);
      return done(`Environment: ${action}`);
    case "backups": {
      const id = text(op.id, 64);
      const backups: Record<string, string> = {
        create: `Created a backup${op.note ? `: ${text(op.note, 200)}` : ""}`,
        delete: `Deleted backup ${id}`,
        restore: `Restored backup ${id}${op.scope && op.scope !== "all" ? ` (${text(op.scope, 20)} only)` : ""}`,
        recover: `Recovered backup ${id}`,
      };
      return done(backups[action] ?? `Backups: ${action} ${id}`.trim());
    }
    case "cron-jobs": {
      const job = op.schedule ? `${text(op.schedule, 80)} ` : "";
      const cron: Record<string, string> = {
        add: "Added a cron job",
        edit: `Changed cron job ${text(op.id, 64)}`,
        pause: `Paused cron job ${text(op.id, 64)}`,
        resume: `Resumed cron job ${text(op.id, 64)}`,
        run: `Ran cron job ${text(op.id, 64)} now`,
        delete: `Deleted cron job ${text(op.id, 64)}`,
      };
      return done(cron[action] ?? `Cron jobs: ${action}`, {
        ...(op.command ? { command: `${job}${command(op.command)}` } : {}),
      });
    }
    case "logs":
      if (action === "clear") return done(`Cleared log ${text(op.name, 255)}`);
      return done(`Logs: ${action}`);
    case "vhost":
      return done(action === "save" ? "Saved the NGINX vhost" : `Vhost: ${action}`);
    default:
      return done(`${section}: ${action}`);
  }
}

/** One line for a domain change on the Domains page or its AI tool. */
export function describeDomainOperation(input: unknown): ActivityDescription | null {
  const op = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const action = text(op.action, 60);
  if (!action || READ_ACTIONS.has(action)) return null;
  const domain = text(op.domain, 253);
  const ssl = (summary: string) => ({ kind: "ssl" as const, action: `domains.${action}`, summary });
  const domains = (summary: string) => ({ kind: "domains" as const, action: `domains.${action}`, summary });
  switch (action) {
    case "add-alias":
      return domains(`Added domain ${domain}${op.includeWww ? " (with www)" : ""}`);
    case "remove-alias":
      return domains(`Removed domain ${domain}`);
    case "set-www-redirect":
      return domains(`Turned the www redirect for ${domain} ${op.enabled ? "on" : "off"}`);
    case "set-www-canonical":
      return domains(`Set the preferred address of ${domain} to ${text(op.mode, 20)}`);
    case "set-block":
      return domains(
        op.block === "none"
          ? "Unblocked the system domain"
          : `Blocked the system domain (${text(op.block, 20)}${op.redirectTo ? ` to ${text(op.redirectTo, 253)}` : ""})`,
      );
    case "issue-ssl":
      return ssl(
        `Requested SSL for ${(Array.isArray(op.domains) ? op.domains : []).map((item) => text(item, 253)).filter(Boolean).join(", ") || "the website"}`,
      );
    case "ensure-ssl":
      return ssl("Checked and renewed SSL certificates");
    default:
      return domains(`Domains: ${action}${domain ? ` ${domain}` : ""}`);
  }
}

function channelOf(actor: PanelActor | null): ActivityEntry["channel"] {
  if (!actor) return "system";
  return actor.authentication === "mcp"
    ? "ai"
    : actor.authentication === "api-token"
      ? "api"
      : "browser";
}

function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return maskSecrets(text(message, 300)) || "The action failed.";
}

/** Appends one entry. Never throws: activity must not break the action it describes. */
export async function recordActivity(
  actor: PanelActor | null,
  site: string | null,
  description: ActivityDescription,
  result: "success" | "failure",
  error?: unknown,
) {
  try {
    const now = Date.now();
    await store.mutate((value) => {
      value.seq += 1;
      value.entries.push({
        seq: value.seq,
        id: randomUUID(),
        at: new Date(now).toISOString(),
        kind: description.kind,
        action: description.action,
        summary: description.summary,
        site: site ? site.toLowerCase() : null,
        actor: actor?.user.username ?? null,
        channel: channelOf(actor),
        result,
        ...(description.command ? { command: description.command } : {}),
        ...(result === "failure" ? { error: errorText(error) } : {}),
      });
      const oldest = new Date(now - KEEP_MS).toISOString();
      value.entries = value.entries
        .filter((item) => item.at >= oldest)
        .slice(-MAX_ENTRIES);
    });
  } catch (reason) {
    console.error("Could not record website activity:", reason);
  }
}

/** Runs `work` and records it as one success or failure entry. */
export async function withActivity<T>(
  actor: PanelActor | null,
  site: string | null,
  description: ActivityDescription | null,
  work: () => Promise<T>,
): Promise<T> {
  if (!description) return work();
  try {
    const value = await work();
    await recordActivity(actor, site, description, "success");
    return value;
  } catch (error) {
    await recordActivity(actor, site, description, "failure", error);
    throw error;
  }
}

/**
 * Entries after `after` (a sequence number), oldest first, that this account
 * may see: Super Admins see everything; everyone else sees only the websites
 * they can open.
 */
export async function listActivity(
  visibleSites: Set<string> | "all",
  options: { after?: number; limit?: number } = {},
) {
  const { seq, entries } = await store.load();
  // A cursor beyond the record (the file was reset) starts again from the beginning.
  const after =
    Number.isSafeInteger(options.after) && options.after! <= seq ? options.after! : 0;
  const limit = Math.min(500, Math.max(1, options.limit ?? 200));
  const visible = entries.filter(
    (item) =>
      item.seq > after &&
      (visibleSites === "all" || (item.site !== null && visibleSites.has(item.site))),
  );
  const page = visible.slice(0, limit);
  return {
    entries: page,
    // A cursor past entries this account cannot see, so they are not re-read.
    cursor: page.length < visible.length ? page.at(-1)!.seq : seq,
    more: page.length < visible.length,
  };
}
