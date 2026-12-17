import { isIP } from "node:net";
import { z } from "zod4";
import { AppError } from "@/server/cloudpanel/errors";
import { getPublicJson } from "@/server/network/public-origin";
import { rateLimit } from "@/server/security/request";

/**
 * Client ID Metadata Documents: an AI app identifies itself with an HTTPS
 * address instead of registering. The address is fetched by this server, so it
 * goes through the public-address check and is never followed elsewhere.
 */
export type MetadataClient = {
  id: string;
  clientName: string;
  redirectUris: string[];
};

const MAX_DOCUMENT_BYTES = 10 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const MIN_CACHE_MS = 5 * 60_000;
const MAX_CACHE_MS = 24 * 60 * 60_000;
const MAX_CACHED = 200;

const cache = new Map<string, { client: MetadataClient; expiresAt: number }>();

const strings = z.array(z.string().min(1).max(2048)).min(1).max(20);
const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(200),
  redirect_uris: strings,
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  client_secret: z.undefined().optional(),
  client_secret_expires_at: z.undefined().optional(),
});

/** True when an OAuth client_id is a metadata address rather than a registered id. */
export function isMetadataClientId(value: string) {
  if (!value.startsWith("https://") || value.length > 1024) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // The address is an identifier: accept only its one canonical spelling.
  return (
    url.href === value &&
    url.pathname !== "/" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.hostname.includes(".") &&
    isIP(url.hostname) === 0
  );
}

export function parseClientMetadata(
  id: string,
  value: unknown,
  validRedirect: (uri: string) => boolean,
): MetadataClient {
  const parsed = documentSchema.safeParse(value);
  const invalid = (reason: string) =>
    new AppError(
      "INVALID_REQUEST",
      `This app's identity document cannot be used: ${reason}`,
      400,
    );
  if (!parsed.success) throw invalid("it is incomplete or malformed.");
  const document = parsed.data;
  if (document.client_id !== id)
    throw invalid("it describes a different app.");
  // ChatGPT prefers a signed assertion and lists "none" as an alternative.
  const methods = [
    document.token_endpoint_auth_method ?? "none",
    ...(document.token_endpoint_auth_methods_supported ?? []),
  ];
  if (!methods.includes("none"))
    throw invalid("it does not support public clients with PKCE.");
  if (
    document.grant_types &&
    !document.grant_types.includes("authorization_code")
  )
    throw invalid("it does not support browser sign-in.");
  if (document.response_types && !document.response_types.includes("code"))
    throw invalid("it does not support authorization codes.");
  if (!document.redirect_uris.every(validRedirect))
    throw invalid("it contains an unsafe return address.");
  return {
    id,
    clientName: document.client_name
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 100),
    redirectUris: document.redirect_uris,
  };
}

export async function resolveMetadataClient(
  id: string,
  validRedirect: (uri: string) => boolean,
  load: typeof getPublicJson = getPublicJson,
): Promise<MetadataClient> {
  const now = Date.now();
  const known = cache.get(id);
  if (known && known.expiresAt > now) return known.client;
  // Unauthenticated callers choose the address, so bound outgoing requests.
  rateLimit("mcp-client-metadata", 60, 60_000);
  const { body, cacheControl } = await load(
    id,
    MAX_DOCUMENT_BYTES,
    FETCH_TIMEOUT_MS,
  );
  const client = parseClientMetadata(id, body, validRedirect);
  // Only valid documents are remembered; failures are always retried.
  const age = Number(/max-age=(\d{1,9})/i.exec(cacheControl)?.[1] ?? 0) * 1000;
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(id, {
    client,
    expiresAt: now + Math.min(Math.max(age, MIN_CACHE_MS), MAX_CACHE_MS),
  });
  return client;
}

export function clearClientMetadataCacheForTests() {
  cache.clear();
}
