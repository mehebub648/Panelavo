import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type ElicitRequestParams,
  type ElicitResult,
  type Tool,
} from "@modelcontextprotocol/client";
import { z } from "zod";
import { panelFetch, panelJson } from "./network";
import { pluginTransaction, requireGroup, type PluginServer } from "./store";

export const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096),
  refresh_token: z.string().min(1).max(4096),
  token_type: z.string().refine((s) => s.toLowerCase() === "bearer"),
  expires_in: z.number().int().positive().max(86400),
  scope: z.literal("panelavo:access"),
});
const refreshes = new Map<string, Promise<PluginServer>>();

export async function serverCredentials(
  groupId: string,
  serverId: string,
): Promise<PluginServer> {
  const current = await pluginTransaction((s) =>
    requireGroup(s, groupId).servers.find((r) => r.id === serverId),
  );
  if (!current)
    throw new Error(
      "This server is not connected to your plugin. List your servers first.",
    );
  if (current.expiresAt > Date.now() + 30_000) return current;
  const key = `${groupId}:${serverId}`;
  const existing = refreshes.get(key);
  if (existing) return existing;
  const refreshing = (async () => {
    const tokens = tokenSchema.parse(
      await panelJson(
        current.origin,
        "/oauth/token",
        new URLSearchParams({
          grant_type: "refresh_token",
          client_id: current.clientId,
          refresh_token: current.refreshToken,
          resource: `${current.origin}/mcp`,
        }),
        true,
      ),
    );
    return pluginTransaction((s) => {
      const remote = requireGroup(s, groupId).servers.find(
        (r) => r.id === serverId,
      );
      if (!remote || remote.refreshToken !== current.refreshToken)
        throw new Error("The server connection changed. Retry the request.");
      remote.accessToken = tokens.access_token;
      remote.refreshToken = tokens.refresh_token;
      remote.expiresAt = Date.now() + tokens.expires_in * 1000;
      return { ...remote };
    });
  })().finally(() => refreshes.delete(key));
  refreshes.set(key, refreshing);
  return refreshing;
}

type Elicit = (params: ElicitRequestParams) => Promise<ElicitResult>;
type PanelConnection = {
  client: Client;
  transport: StreamableHTTPClientTransport;
};

function panelConnection(
  remote: PluginServer,
  elicit?: Elicit,
): PanelConnection {
  const client = new Client(
    { name: "Panelavo Connect", version: "1.0.0" },
    {
      capabilities: elicit ? { elicitation: { form: {} } } : {},
    },
  );
  if (elicit)
    client.setRequestHandler("elicitation/create", (request) =>
      elicit(request.params),
    );
  const transport = new StreamableHTTPClientTransport(
    new URL(`${remote.origin}/mcp`),
    {
      authProvider: { token: async () => remote.accessToken },
      fetch: panelFetch,
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 1000,
        initialReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
    },
  );
  return { client, transport };
}

export async function withPanelClient<T>(
  remote: PluginServer,
  work: (client: Client) => Promise<T>,
  elicit?: Elicit,
): Promise<T> {
  const { client, transport } = panelConnection(remote, elicit);
  try {
    await client.connect(transport, { timeout: 20_000 });
    return await work(client);
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await client.close();
  }
}

// A fresh session costs the server six requests (initialize, initialized,
// event stream, tool list, call, session end), each re-checking the token
// and the live account. Read-only calls therefore reuse one session per
// connected server for a minute, with its tool list. The server still
// authorizes every call, so nothing kept here grants more than it allows.
const SESSION_IDLE_MS = 60_000;
const TOOLS_MAX_AGE_MS = 60_000;
type PooledSession = {
  key: string;
  token: string;
  ready: Promise<PanelConnection>;
  tools?: { list: Tool[]; at: number };
  users: number;
  timer?: ReturnType<typeof setTimeout>;
};
// Next.js loads this module more than once; one pool serves them all.
const pooled = ((
  globalThis as typeof globalThis & {
    __panelavoPluginSessions?: Map<string, PooledSession>;
  }
).__panelavoPluginSessions ??= new Map());

const sessionKey = (groupId: string, serverId: string) =>
  `${groupId}:${serverId}`;

function dropSession(session: PooledSession) {
  if (pooled.get(session.key) === session) pooled.delete(session.key);
  clearTimeout(session.timer);
  void session.ready.then(
    async ({ client, transport }) => {
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
    () => undefined,
  );
}

/** Ends reused sessions for one connected server, or for a whole connection. */
export function dropPanelSessions(groupId: string, serverId?: string) {
  for (const session of [...pooled.values()])
    if (
      serverId
        ? session.key === sessionKey(groupId, serverId)
        : session.key.startsWith(`${groupId}:`)
    )
      dropSession(session);
}

/** The reused session's tool list, when one is current for this token. */
export function cachedPanelTools(
  groupId: string,
  remote: PluginServer,
): Tool[] | undefined {
  const session = pooled.get(sessionKey(groupId, remote.id));
  return session?.token === remote.accessToken &&
    session.tools &&
    Date.now() - session.tools.at <= TOOLS_MAX_AGE_MS
    ? session.tools.list
    : undefined;
}

export type PanelSession = {
  client: Client;
  /** The server's tool list, reused for up to a minute unless `fresh`. */
  tools(options?: { fresh?: boolean }): Promise<Tool[]>;
};

/**
 * Runs read-only work on the connected server's reused session. Use it only
 * for read-only tools: when a reused session fails, the work runs once more
 * on a fresh session (not after cancellation or a timeout).
 */
export async function withPanelSession<T>(
  groupId: string,
  remote: PluginServer,
  work: (session: PanelSession) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const key = sessionKey(groupId, remote.id);
  for (let attempt = 0; ; attempt++) {
    let session = pooled.get(key);
    if (session && session.token !== remote.accessToken) {
      dropSession(session);
      session = undefined;
    }
    const reused = Boolean(session);
    if (!session) {
      const connection = panelConnection(remote);
      session = {
        key,
        token: remote.accessToken,
        users: 0,
        ready: connection.client
          .connect(connection.transport, { timeout: 20_000 })
          .then(() => connection),
      };
      pooled.set(key, session);
    }
    const current = session;
    current.users++;
    clearTimeout(current.timer);
    try {
      const { client } = await current.ready;
      return await work({
        client,
        async tools(options = {}) {
          if (
            options.fresh ||
            !current.tools ||
            Date.now() - current.tools.at > TOOLS_MAX_AGE_MS
          )
            current.tools = {
              list: (await client.listTools()).tools,
              at: Date.now(),
            };
          return current.tools.list;
        },
      });
    } catch (error) {
      dropSession(current);
      if (
        !reused ||
        attempt > 0 ||
        signal?.aborted ||
        (error instanceof SdkError &&
          error.code === SdkErrorCode.RequestTimeout)
      )
        throw error;
    } finally {
      current.users--;
      if (current.users === 0 && pooled.get(key) === current) {
        current.timer = setTimeout(() => dropSession(current), SESSION_IDLE_MS);
        current.timer.unref?.();
      }
    }
  }
}

export async function disconnectServer(groupId: string, serverId: string) {
  dropPanelSessions(groupId, serverId);
  // Erase the local credential even if the originating server is offline.
  const remote = await pluginTransaction((s) => {
    const group = requireGroup(s, groupId);
    const found = group.servers.find((r) => r.id === serverId);
    group.servers = group.servers.filter((r) => r.id !== serverId);
    return found;
  });
  if (!remote) return;
  await revokeRemote(remote);
}

export async function revokeRemote(remote: PluginServer) {
  await panelJson(
    remote.origin,
    "/oauth/revoke",
    new URLSearchParams({
      client_id: remote.clientId,
      token: remote.refreshToken,
      token_type_hint: "refresh_token",
    }),
    true,
  ).catch(() => undefined);
}
