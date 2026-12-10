import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type JsonStore<T> = {
  load: () => Promise<T>;
  save: (value: T) => Promise<void>;
  mutate: <R>(change: (value: T) => R | Promise<R>) => Promise<R>;
};

function dataDirectory() {
  return process.env.PANEL_DATA_DIR || join(process.cwd(), ".data");
}

async function replaceFile(temporary: string, destination: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        !["EACCES", "EBUSY", "EPERM"].includes(code ?? "") ||
        attempt >= 5
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

type FileIdentity = { ino: bigint; mtimeNs: bigint; size: bigint };

async function identify(path: string): Promise<FileIdentity> {
  const { ino, mtimeNs, size } = await stat(path, { bigint: true });
  return { ino, mtimeNs, size };
}

function sameFile(a: FileIdentity, b: FileIdentity) {
  return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

/**
 * Creates a private JSON store with one shared read-fallback and atomic-write
 * policy. Paths are resolved per operation so tests can override PANEL_DATA_DIR
 * after importing a store module.
 */
export function jsonStore<T>(
  filename: string,
  fallback: () => T,
  normalize: (value: unknown) => T = (value) => value as T,
  strict = false,
): JsonStore<T> {
  const file = () => join(dataDirectory(), filename);
  let saveQueue: Promise<unknown> = Promise.resolve();
  // The last text read or written, reused while the file's inode, mtime and
  // size are unchanged. External tools (state import, update recovery) also
  // write `.data`, so every load still checks the file; it just skips the
  // read. Each load parses afresh, so callers never share mutable objects.
  let snapshot: (FileIdentity & { path: string; text: string }) | undefined;
  async function readText(path: string) {
    const identity = await identify(path).catch((error: unknown) => {
      snapshot = undefined;
      throw error;
    });
    if (snapshot?.path === path && sameFile(snapshot, identity))
      return snapshot.text;
    // A replacement between stat and read only caches newer text under older
    // identity, which forces another read next time; it is never stale.
    const text = await readFile(path, "utf8");
    snapshot = { path, text, ...identity };
    return text;
  }
  async function load() {
    try {
      return normalize(JSON.parse(await readText(file())));
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
      return fallback();
    }
  }
  async function persist(value: T) {
    await mkdir(dataDirectory(), { recursive: true, mode: 0o700 });
    const path = file();
    const temporary = `${path}.${randomUUID()}.tmp`;
    const text = JSON.stringify(value);
    snapshot = undefined;
    await writeFile(temporary, text, { mode: 0o600 });
    // Identify the temporary file: rename keeps it, and a later external
    // write would change it, so the cached text cannot outlive this file.
    const identity = await identify(temporary);
    await replaceFile(temporary, path);
    snapshot = { path, text, ...identity };
  }
  function queued<R>(work: () => Promise<R>) {
    const operation = saveQueue.then(work);
    saveQueue = operation.catch(() => undefined);
    return operation;
  }
  return {
    load,
    save: (value) => queued(() => persist(value)),
    mutate: (change) =>
      queued(async () => {
        const value = await load();
        const result = await change(value);
        await persist(value);
        return result;
      }),
  };
}
