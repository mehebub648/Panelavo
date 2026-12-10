type QueueGlobals = typeof globalThis & {
  __panelavoFileQueues?: Map<string, Promise<void>>;
};

// Next.js can load one store module more than once in a process: the
// instrumentation bundle that runs the schedulers gets its own copy next to
// the route bundles. Keeping the queues on globalThis, keyed by file path,
// serializes every copy's writes to the same file.
const queues = ((globalThis as QueueGlobals).__panelavoFileQueues ??=
  new Map());

/** Runs `work` after every operation already queued for `path`, process-wide. */
export function serializeFile<R>(
  path: string,
  work: () => Promise<R>,
): Promise<R> {
  const operation = (queues.get(path) ?? Promise.resolve()).then(work);
  const tail = operation.then(
    () => undefined,
    () => undefined,
  );
  queues.set(path, tail);
  void tail.then(() => {
    if (queues.get(path) === tail) queues.delete(path);
  });
  return operation;
}

/** Resolves once every operation already queued for `path` has finished. */
export async function fileSettled(path: string) {
  await queues.get(path);
}
