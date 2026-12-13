import { isIP } from "node:net";
import { z } from "zod";
import type { SessionRecord } from "./session";
import {
  listInternalPanelavoSsoLinks,
  type PanelavoSsoLink,
} from "./panelavo-sso-store";
import { isMcpCloudInterfaceGrantActive } from "@/server/mcp/oauth";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import { AppError } from "@/server/cloudpanel/errors";
import { recordCloudServerIdentity } from "@/server/settings/store";

const ENDPOINT = "https://panelavo.cloud/api/account/servers";
const UUID = z.string().uuid();
const normalHttpsOrigin = z
  .string()
  .max(500)
  .transform((value, context) => {
    try {
      const url = new URL(value);
      const hostname = url.hostname.toLowerCase();
      const publicHostname =
        hostname.includes(".") &&
        !hostname.endsWith(".") &&
        !hostname.endsWith(".local") &&
        !hostname.endsWith(".localhost") &&
        isIP(hostname) === 0 &&
        hostname
          .split(".")
          .every(
            (label) =>
              label.length > 0 &&
              label.length <= 63 &&
              /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
          );
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash ||
        url.pathname !== "/" ||
        value !== url.origin ||
        !publicHostname
      )
        throw new Error();
      return url.origin;
    } catch {
      context.addIssue({ code: "custom", message: "Invalid server origin" });
      return z.NEVER;
    }
  });
const serverSchema = z
  .object({
    id: UUID,
    origin: normalHttpsOrigin,
    serverIp: z
      .string()
      .max(64)
      .refine((value) => isIP(value) !== 0)
      .nullable(),
    region: z.string().max(160).nullable(),
    label: z.string().max(80).nullable().optional(),
    localUsername: z.string().min(1).max(200),
    status: z.enum(["active", "reauthorize"]),
  })
  .strict();
const responseSchema = z
  .object({
    subject: z.string().min(1).max(200),
    username: z.string().min(1).max(200),
    source: z
      .object({
        connectionId: UUID,
        origin: normalHttpsOrigin,
        installationId: UUID,
        userId: z.string().min(1).max(200),
      })
      .strict(),
    expiresAt: z.number().int().positive(),
    servers: z.array(serverSchema).max(50),
  })
  .strict();

export type PanelavoAccountServer = {
  id: string;
  origin: string;
  serverIp: string | null;
  region: string | null;
  label?: string | null;
  localUsername: string;
  status: "active" | "reauthorize";
  current: boolean;
};

export type PanelavoAccountServers =
  | { state: "link_required"; servers: []; message: string }
  | {
      state: "choose_account";
      servers: [];
      accounts: Array<{ id: string; username: string }>;
    }
  | {
      state: "sign_in";
      servers: [];
      account: { username: string };
      signInUrl: string;
      message: string;
    }
  | {
      state: "ready";
      account: { username: string };
      servers: PanelavoAccountServer[];
    };

function signIn(link: PanelavoSsoLink): PanelavoAccountServers {
  return {
    state: "sign_in",
    account: { username: link.cloudUsername || "Panelavo account" },
    servers: [],
    signInUrl: `/api/auth/panelavo/start?connection=${encodeURIComponent(link.connectionId)}`,
    message: "Sign in with Panelavo again to refresh your connected servers.",
  };
}

function freshestPerSubject(links: PanelavoSsoLink[]) {
  const selected = new Map<string, PanelavoSsoLink>();
  for (const link of links) {
    const current = selected.get(link.subject);
    const usable = Boolean(
      link.serverListToken && (link.serverListExpiresAt ?? 0) > Date.now(),
    );
    const currentUsable = Boolean(
      current?.serverListToken &&
      (current.serverListExpiresAt ?? 0) > Date.now(),
    );
    if (
      !current ||
      (usable && !currentUsable) ||
      (usable === currentUsable && link.createdAt > current.createdAt)
    )
      selected.set(link.subject, link);
  }
  return [...selected.values()];
}

type AccountServersInput = {
  session: { record: SessionRecord };
  localUserId: string;
  accountId?: string;
  fetcher?: typeof fetch;
};

async function resolveAccountLink(
  input: AccountServersInput,
): Promise<PanelavoSsoLink | PanelavoAccountServers> {
  if (input.session.record.twoFactorPending)
    throw new AppError(
      "FORBIDDEN",
      "Complete verification before switching servers.",
      403,
    );
  const links = await listInternalPanelavoSsoLinks(input.localUserId);
  if (!links.length)
    return {
      state: "link_required",
      servers: [],
      message:
        "Link your Panelavo account from My profile to switch servers here.",
    };

  let link: PanelavoSsoLink | undefined;
  if (input.session.record.panelavoSsoLinkId) {
    link = links.find(
      (candidate) => candidate.id === input.session.record.panelavoSsoLinkId,
    );
  } else if (input.accountId) {
    const parsed = UUID.safeParse(input.accountId);
    if (!parsed.success)
      throw new AppError(
        "INVALID_REQUEST",
        "Select a valid Panelavo account.",
        400,
      );
    link = links.find((candidate) => candidate.id === parsed.data);
    if (!link)
      throw new AppError(
        "FORBIDDEN",
        "That Panelavo account is not linked here.",
        403,
      );
  } else {
    const accounts = freshestPerSubject(links);
    if (accounts.length > 1)
      return {
        state: "choose_account",
        servers: [],
        accounts: accounts.map((candidate) => ({
          id: candidate.id,
          username: candidate.cloudUsername || "Panelavo account",
        })),
      };
    link = accounts[0];
  }
  if (!link)
    throw new AppError(
      "FORBIDDEN",
      "The linked Panelavo account is unavailable.",
      403,
    );
  if (!(await isMcpCloudInterfaceGrantActive(link.grantId, link.localUserId)))
    return signIn(link);
  if (
    !link.serverListToken ||
    !link.serverListExpiresAt ||
    link.serverListExpiresAt <= Date.now()
  )
    return signIn(link);

  return link;
}

export async function loadPanelavoAccountServers(
  input: AccountServersInput,
): Promise<PanelavoAccountServers> {
  const resolved = await resolveAccountLink(input);
  if (!("id" in resolved)) return resolved;
  return fetchAccountServers(resolved, input.fetcher);
}

async function fetchAccountServers(
  link: PanelavoSsoLink,
  fetcher: typeof fetch = fetch,
): Promise<PanelavoAccountServers> {
  let response: Response;
  try {
    response = await fetcher(ENDPOINT, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${link.serverListToken}`,
        "x-panelavo-account-servers-version": "2",
      },
    });
  } catch {
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Connected servers could not be loaded. Try again shortly.",
      503,
    );
  }
  if (response.status === 401 || response.status === 403) return signIn(link);
  if (!response.ok)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Connected servers could not be loaded. Try again shortly.",
      503,
    );
  const parsed = responseSchema.safeParse(
    await response.json().catch(() => null),
  );
  if (!parsed.success)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Panelavo Cloud returned an invalid server list.",
      503,
    );
  const body = parsed.data;
  const panelDomain = getPanelPublicDomain();
  const nativeOrigin = panelDomain ? `https://${panelDomain}` : null;
  if (
    body.subject !== link.subject ||
    body.source.connectionId !== link.connectionId ||
    body.source.origin !== nativeOrigin ||
    body.source.installationId !== link.installationId ||
    body.source.userId !== link.localUserId ||
    body.expiresAt !== link.serverListExpiresAt ||
    body.expiresAt <= Date.now()
  )
    throw new AppError(
      "FORBIDDEN",
      "The connected server list does not match this Panelavo account.",
      403,
    );
  const servers = body.servers.map((server) => ({
    ...server,
    current: server.origin === nativeOrigin,
  }));
  const current = servers.find((server) => server.current);
  if (current) await rememberCloudIdentity(current.label ?? null, current.region);
  return { state: "ready", account: { username: body.username }, servers };
}

async function rememberCloudIdentity(label: string | null, region: string | null) {
  try {
    await recordCloudServerIdentity({ label, region });
  } catch (error) {
    console.error("Could not save this server's Panelavo Cloud label:", error);
  }
}

const REFRESH_MS = 15 * 60_000;
const refreshedAt: Map<string, number> = ((
  globalThis as { __panelCloudIdentityRefresh?: Map<string, number> }
).__panelCloudIdentityRefresh ??= new Map());

/**
 * Refreshes this server's Cloud label and location in the background, at most
 * every 15 minutes per user, using the signed-in user's linked account.
 * Failures are ignored: the last saved values stay on screen.
 */
export function refreshCloudServerIdentity(input: AccountServersInput) {
  if (input.session.record.twoFactorPending) return;
  const last = refreshedAt.get(input.localUserId) ?? 0;
  if (Date.now() - last < REFRESH_MS) return;
  refreshedAt.set(input.localUserId, Date.now());
  void loadPanelavoAccountServers(input).catch(() => undefined);
}

export async function updatePanelavoAccountServerLabel(
  input: AccountServersInput & { connectionId: string; label: string },
): Promise<{ label: string | null }> {
  const connectionId = UUID.parse(input.connectionId);
  const label = z
    .string()
    .trim()
    .max(80)
    .refine(
      (value) => !/[\u0000-\u001f\u007f]/.test(value),
      "Use a single-line server label.",
    )
    .parse(input.label);
  const resolved = await resolveAccountLink(input);
  if (!("id" in resolved))
    throw new AppError(
      "FORBIDDEN",
      "Sign in with your linked Panelavo account before editing labels.",
      403,
    );
  const servers = await fetchAccountServers(resolved, input.fetcher);
  if (servers.state !== "ready")
    throw new AppError(
      "FORBIDDEN",
      "Sign in with Panelavo again before editing labels.",
      403,
    );
  if (!servers.servers.some((server) => server.id === connectionId))
    throw new AppError(
      "FORBIDDEN",
      "This server is not connected to your Panelavo account.",
      403,
    );
  let response: Response;
  try {
    response = await (input.fetcher ?? fetch)(
      `${ENDPOINT}/${connectionId}/label`,
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${resolved.serverListToken}`,
        },
        body: JSON.stringify({ label }),
      },
    );
  } catch {
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The server label could not be saved. Try again shortly.",
      503,
    );
  }
  if ([401, 403].includes(response.status))
    throw new AppError(
      "FORBIDDEN",
      "Sign in with Panelavo again before editing labels.",
      403,
    );
  if (!response.ok)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The server label could not be saved. Try again shortly.",
      503,
    );
  const result = z
    .object({ label: z.string().max(80).nullable() })
    .strict()
    .safeParse(await response.json().catch(() => null));
  if (!result.success || result.data.label !== (label || null))
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Panelavo Cloud did not confirm the saved label. Refresh and try again.",
      503,
    );
  const edited = servers.servers.find((server) => server.id === connectionId);
  if (edited?.current) await rememberCloudIdentity(result.data.label, edited.region);
  return result.data;
}
