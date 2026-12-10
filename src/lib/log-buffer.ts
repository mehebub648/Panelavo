/** One read of a website log, as the logs section's `read` action returns it. */
export type LogChunk = {
  name: string;
  size: number;
  modified?: number;
  inode?: number;
  /** Byte positions in the file of `content`. */
  start: number;
  end: number;
  content: string;
  /** The file was replaced or shrank, so this read starts again from its newest part. */
  reset?: boolean;
  /** A follow read was too far behind and jumped to the newest part. */
  skipped?: boolean;
};

/** What a read returns; servers before broker protocol 37 send only name, content and truncated. */
export type LogRead = Partial<LogChunk> & {
  name: string;
  content?: string;
  truncated?: boolean;
};

/**
 * A read with byte positions. A read from an older server has none, so it
 * becomes a whole view that cannot be followed or extended (legacy).
 */
export function chunkFromRead(
  read: LogRead,
): LogChunk & { legacy?: boolean; truncated?: boolean } {
  if ([read.size, read.start, read.end].every(Number.isInteger))
    return read as LogChunk;
  const content = read.content ?? "";
  const size = new TextEncoder().encode(content).length;
  return {
    name: read.name,
    size,
    start: 0,
    end: size,
    content,
    legacy: true,
    truncated: read.truncated === true,
  };
}

/** The part of a log loaded in the viewer. */
export type LogView = {
  name: string;
  size: number;
  modified?: number;
  inode?: number;
  start: number;
  end: number;
  text: string;
  /** Entries between the loaded parts were skipped while following. */
  skipped?: boolean;
  /** From a server without byte positions: no following or earlier parts. */
  legacy?: boolean;
  /** For a legacy view: older entries exist. */
  truncated?: boolean;
};

/** Bytes requested per read; the bridge never returns more. */
export const LOG_READ_LIMIT = 512 * 1024;
/** Characters kept in the viewer; the oldest lines go first. */
export const LOG_VIEW_LIMIT = 2 * 1024 * 1024;

export function viewFromChunk(
  chunk: LogChunk & { legacy?: boolean; truncated?: boolean },
): LogView {
  return {
    name: chunk.name,
    size: chunk.size,
    modified: chunk.modified,
    inode: chunk.inode,
    start: chunk.start,
    end: chunk.end,
    text: chunk.content,
    ...(chunk.skipped ? { skipped: true } : {}),
    ...(chunk.legacy
      ? { legacy: true, truncated: chunk.truncated === true }
      : {}),
  };
}

/** Adds a follow read after the loaded text, or starts over when the file was reset. */
export function appendChunk(view: LogView, chunk: LogChunk): LogView {
  if (chunk.reset || chunk.skipped || chunk.start !== view.end)
    return viewFromChunk(chunk);
  return keepNewest({
    ...view,
    size: chunk.size,
    modified: chunk.modified ?? view.modified,
    inode: chunk.inode ?? view.inode,
    end: chunk.end,
    text: view.text + chunk.content,
  });
}

/** Adds an earlier read before the loaded text, or starts over when the file was reset. */
export function prependChunk(view: LogView, chunk: LogChunk): LogView {
  if (chunk.reset || chunk.end !== view.start) return viewFromChunk(chunk);
  return {
    ...view,
    size: chunk.size,
    start: chunk.start,
    text: chunk.content + view.text,
  };
}

/** Drops the oldest whole lines once the loaded text passes LOG_VIEW_LIMIT. */
function keepNewest(view: LogView): LogView {
  if (view.text.length <= LOG_VIEW_LIMIT) return view;
  const newline = view.text.indexOf("\n", view.text.length - LOG_VIEW_LIMIT);
  const cut = newline < 0 ? view.text.length - LOG_VIEW_LIMIT : newline + 1;
  return {
    ...view,
    start:
      view.start + new TextEncoder().encode(view.text.slice(0, cut)).length,
    text: view.text.slice(cut),
  };
}

const ANSI_SEQUENCE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);

/** Removes terminal colour and cursor codes (PM2 logs often carry them). */
export function stripAnsi(text: string) {
  return text.replace(ANSI_SEQUENCE, "");
}

/** Lines containing `query`, ignoring case. */
export function matchingLines(text: string, query: string) {
  const needle = query.toLowerCase();
  const lines = text
    .split("\n")
    .filter((line) => line.toLowerCase().includes(needle));
  return { text: lines.join("\n"), count: lines.length };
}
