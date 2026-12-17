// Preferred public address for each bare/www domain pair a website serves.
// "apex" redirects www.<name> to <name>, "www" the other way round, and
// "both" serves both addresses without a redirect.
export type WwwCanonicalMode = "apex" | "www" | "both";

export const WWW_CANONICAL_MODES = ["apex", "www", "both"] as const;

/** A pair that forms with no stated preference uses the bare domain. */
export const DEFAULT_WWW_CANONICAL: WwwCanonicalMode = "apex";

type CanonicalMeta = {
  aliases: string[];
  wwwCanonical?: Record<string, WwwCanonicalMode>;
  wwwRedirects?: string[];
};

/** Bare names whose www companion is also served. */
export function wwwPairs(aliases: string[]): string[] {
  return aliases.filter(
    (name) => !name.startsWith("www.") && aliases.includes(`www.${name}`),
  );
}

/**
 * The mode in force for every served pair. Pairs saved before the bare-domain
 * default existed carry no entry and keep serving both addresses; the legacy
 * `wwwRedirects` list still means "prefer www".
 */
export function effectiveWwwCanonical(
  meta: CanonicalMeta,
): Record<string, WwwCanonicalMode> {
  return Object.fromEntries(
    wwwPairs(meta.aliases).map((name) => [
      name,
      meta.wwwCanonical?.[name] ??
        (meta.wwwRedirects?.includes(name) ? "www" : "both"),
    ]),
  );
}

/**
 * Records a preference for every pair that `next` forms and `previous` did
 * not, unless one is already stored. Existing choices are never replaced.
 */
export function withNewPairPreferences(
  previous: string[],
  next: string[],
  current: Record<string, WwwCanonicalMode> | undefined,
  preferred: WwwCanonicalMode = DEFAULT_WWW_CANONICAL,
): Record<string, WwwCanonicalMode> | undefined {
  const before = new Set(wwwPairs(previous));
  const added = wwwPairs(next).filter(
    (name) => !before.has(name) && !current?.[name],
  );
  if (!added.length) return current;
  return {
    ...(current ?? {}),
    ...Object.fromEntries(added.map((name) => [name, preferred])),
  };
}

/** The address a visitor of `host` ends on after the pair redirect. */
export function preferredHost(
  host: string,
  canonical: Record<string, WwwCanonicalMode>,
): string {
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  const mode = canonical[bare];
  if (mode === "apex") return bare;
  if (mode === "www") return `www.${bare}`;
  return host;
}
