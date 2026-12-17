import https from "node:https";

// After a website gains its own domain, many applications keep announcing the
// temporary system domain (site-<id>.<ip>.<base>) in <link rel="canonical">
// and og:url, because their configured site URL still names it. Search
// engines and link previews then follow the temporary address. This reads the
// home page through the local web server, as a visitor of the preferred
// address would see it, and reports those tags. Best effort: any failure
// returns no finding.

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5_000;

type Fetcher = (host: string) => Promise<string | null>;

function fetchHomePage(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const request = https.request(
      {
        host: "127.0.0.1",
        port: 443,
        path: "/",
        method: "GET",
        servername: host,
        headers: {
          host,
          accept: "text/html",
          "user-agent": "Panelavo canonical URL check",
        },
        // The certificate may not cover a just-added address yet; only the
        // page's own markup is read.
        rejectUnauthorized: false,
        timeout: TIMEOUT_MS,
      },
      (response) => {
        const type = String(response.headers["content-type"] ?? "");
        if (response.statusCode !== 200 || !type.includes("html")) {
          response.resume();
          resolve(null);
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("close", () =>
          resolve(Buffer.concat(chunks).toString("utf8")),
        );
        response.on("error", () => resolve(null));
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(null));
    request.end();
  });
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  ).exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : null;
}

function hostOf(value: string): string | null {
  try {
    return new URL(value.replace(/&amp;/g, "&")).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Canonical and Open Graph URLs in `html` that point at `systemDomain`. */
export function systemDomainReferences(
  html: string,
  systemDomain: string,
): { kind: "canonical" | "og:url"; url: string }[] {
  const system = systemDomain.toLowerCase();
  const found: { kind: "canonical" | "og:url"; url: string }[] = [];
  for (const [tag] of html.matchAll(/<(?:link|meta)\b[^>]*>/gi)) {
    const rel = attribute(tag, "rel")?.toLowerCase().split(/\s+/) ?? [];
    const property = (
      attribute(tag, "property") ?? attribute(tag, "name")
    )?.toLowerCase();
    const kind = rel.includes("canonical")
      ? "canonical"
      : property === "og:url"
        ? "og:url"
        : null;
    if (!kind) continue;
    const url = attribute(tag, kind === "canonical" ? "href" : "content");
    if (url && hostOf(url) === system) found.push({ kind, url });
  }
  return found;
}

/**
 * A warning when the page served at `host` still names the system domain in
 * its canonical or Open Graph URL, or null.
 */
export async function systemDomainUrlWarning(
  host: string,
  systemDomain: string,
  fetcher: Fetcher = fetchHomePage,
): Promise<string | null> {
  const html = await fetcher(host).catch(() => null);
  if (!html) return null;
  const found = systemDomainReferences(html, systemDomain);
  if (!found.length) return null;
  const labels = Array.from(
    new Set(
      found.map((item) =>
        item.kind === "canonical" ? "canonical URL" : "Open Graph URL (og:url)",
      ),
    ),
  ).join(" and ");
  return `https://${host}/ still announces the temporary address ${systemDomain} in its ${labels}. Search engines and link previews will follow that address. Change your application's site URL setting (for example APP_URL, WordPress Home and Site URL, or NEXT_PUBLIC_SITE_URL) to https://${host}.`;
}
