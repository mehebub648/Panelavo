import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

// Website activity read from each server by the 10-minute sync: files,
// domains, SSL, commands, deployments and so on. One file per connection,
// outside registry.json (which is rewritten on every change), capped and
// kept 90 days. The server is the source; this is a copy for the timeline.

export const ACTIVITY_KINDS = ["websites", "files", "domains", "ssl", "terminal", "ssh", "git", "deploy", "backups", "databases", "cron", "security", "env", "server"];
const KINDS = new Set(ACTIVITY_KINDS);
const CHANNELS = new Set(["browser", "api", "ai", "system"]);
const UUID = /^[0-9a-f-]{36}$/i;
const DOMAIN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const KEEP_MS = 90 * 86_400_000;
const MAX_PER_SERVER = 3000;

const clean = (value, max) => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ").slice(0, max) : null;

/** One entry from `panelavo_list_activity`, checked field by field, or null. */
export function readActivityEntry(value) {
  if (!value || typeof value !== "object") return null;
  const at = clean(value.at, 40);
  const summary = clean(value.summary, 300);
  const id = clean(value.id, 64);
  if (!id || !summary || !at || !Number.isFinite(Date.parse(at)) || !KINDS.has(value.kind) || !Number.isSafeInteger(value.seq)) return null;
  const site = typeof value.site === "string" && DOMAIN.test(value.site.toLowerCase()) ? value.site.toLowerCase() : null;
  return {
    id, seq: value.seq, at: new Date(at).toISOString(), kind: value.kind,
    action: clean(value.action, 80) ?? "",
    summary, site,
    actor: clean(value.actor, 160),
    channel: CHANNELS.has(value.channel) ? value.channel : "system",
    result: value.result === "failure" ? "failure" : "success",
    ...(clean(value.command, 2000) ? { command: clean(value.command, 2000) } : {}),
    ...(value.result === "failure" && clean(value.error, 300) ? { error: clean(value.error, 300) } : {}),
  };
}

export function createActivityStore(directory) {
  const cache = new Map();
  const queues = new Map();
  const file = (connectionId) => {
    if (!UUID.test(connectionId)) throw new Error("Invalid connection id");
    return join(directory, `${connectionId.toLowerCase()}.json`);
  };
  async function read(connectionId) {
    if (cache.has(connectionId)) return cache.get(connectionId);
    let value = { cursor: 0, entries: [] };
    try {
      const parsed = JSON.parse(await readFile(file(connectionId), "utf8"));
      value = { cursor: Number.isSafeInteger(parsed?.cursor) ? parsed.cursor : 0, entries: (Array.isArray(parsed?.entries) ? parsed.entries : []).map(readActivityEntry).filter(Boolean) };
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    cache.set(connectionId, value);
    return value;
  }
  async function write(connectionId, value) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = file(connectionId);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, target);
    cache.set(connectionId, value);
  }
  // One write at a time per connection.
  function queued(connectionId, work) {
    const next = (queues.get(connectionId) ?? Promise.resolve()).catch(() => undefined).then(work);
    const settled = next.catch(() => undefined);
    queues.set(connectionId, settled);
    void settled.then(() => { if (queues.get(connectionId) === settled) queues.delete(connectionId); });
    return next;
  }
  return {
    async cursor(connectionId) { return (await read(connectionId)).cursor; },
    /** Adds entries (duplicates by id are ignored) and moves the cursor. */
    append(connectionId, entries, cursor) {
      return queued(connectionId, async () => {
        const current = await read(connectionId);
        const known = new Set(current.entries.map((item) => item.id));
        const oldest = new Date(Date.now() - KEEP_MS).toISOString();
        const merged = [...current.entries, ...entries.map(readActivityEntry).filter((item) => item && !known.has(item.id))]
          .filter((item) => item.at >= oldest)
          .sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq)
          .slice(-MAX_PER_SERVER);
        await write(connectionId, { cursor: Number.isSafeInteger(cursor) ? cursor : current.cursor, entries: merged });
      });
    },
    /** Every stored entry of these connections, tagged with its connection id. */
    async list(connectionIds) {
      const lists = await Promise.all(connectionIds.filter((id) => UUID.test(id)).map(async (connectionId) => (await read(connectionId)).entries.map((entry) => ({ ...entry, connectionId }))));
      return lists.flat();
    },
    remove(connectionId) {
      return queued(connectionId, async () => { cache.delete(connectionId); await rm(file(connectionId), { force: true }); });
    },
  };
}
