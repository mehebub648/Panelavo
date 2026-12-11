/** An API failure. `outcomeUnknown` means the panel may still have acted. */
export class ApiError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly outcomeUnknown: boolean;
  constructor(
    message: string,
    details: { code?: string; status?: number; outcomeUnknown?: boolean } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = details.code;
    this.status = details.status;
    this.outcomeUnknown = details.outcomeUnknown ?? false;
  }
}

export type ApiFetchOptions = {
  method?: string;
  /** Sent as JSON. */
  body?: unknown;
  signal?: AbortSignal;
  cache?: RequestCache;
  /** Message used when the response carries none of its own. */
  errorMessage?: string;
  /** Messages for HTTP statuses that may not return the JSON envelope (e.g. 413). */
  statusMessages?: Record<number, string>;
};

const SESSION_EXPIRED_URL = "/login?reason=session-expired";

/**
 * Calls a panel API route and unwraps its `{ success, data, error }` envelope.
 * Server errors throw `ApiError` with the server's message; an expired session
 * goes to the login page, as server-rendered pages do.
 */
export async function apiFetch<T = unknown>(
  url: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const fallback = options.errorMessage ?? "The request failed.";
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      ...(options.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(options.body),
          }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cache ? { cache: options.cache } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError("The panel could not be reached. Check your connection and try again.", {
      outcomeUnknown: true,
    });
  }
  const statusMessage = options.statusMessages?.[response.status];
  if (statusMessage) throw new ApiError(statusMessage, { status: response.status });
  let result: {
    success?: boolean;
    data?: T;
    error?: { code?: string; message?: string };
  };
  try {
    result = await response.json();
  } catch {
    throw new ApiError(fallback, { status: response.status, outcomeUnknown: true });
  }
  if (!result?.success) {
    if (result?.error?.code === "SESSION_EXPIRED" && typeof window !== "undefined")
      window.location.assign(SESSION_EXPIRED_URL);
    throw new ApiError(result?.error?.message || fallback, {
      code: result?.error?.code,
      status: response.status,
    });
  }
  return result.data as T;
}
