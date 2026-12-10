import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  async function load() {
    try {
      return normalize(JSON.parse(await readFile(file(), "utf8")));
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
      return fallback();
    }
  }
  async function persist(value: T) {
    await mkdir(dataDirectory(), { recursive: true, mode: 0o700 });
    const temporary = `${file()}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await replaceFile(temporary, file());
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
