import {
  createHash,
  createPublicKey,
  randomBytes,
  verify as verifySignature,
} from "node:crypto";
import type { CloudPanelSession, CloudPanelUser } from "@/types/cloudpanel";
import { getCloudPanelClient } from "@/server/cloudpanel";
import { AppError } from "@/server/cloudpanel/errors";
import { getOrCreateInstallationId } from "@/server/registration/store";
import { getPanelPublicDomain } from "@/server/sites/panel-self";
import {
  findActiveMcpCloudInterfaceGrant,
  isMcpCloudInterfaceGrantActive,
} from "@/server/mcp/oauth";
import {
  consumePanelavoSsoTransaction,
  findPanelavoSsoLink,
  isPanelavoSsoGrantUnlinked,
  PANELAVO_SSO_ISSUER,
  rebindPanelavoSsoLinkCredential,
  savePanelavoSsoLink,
  savePanelavoServerListCredential,
  savePanelavoSsoTransaction,
  type PanelavoSsoLink,
  type PanelavoSsoTransaction,
} from "./panelavo-sso-store";
import { revokePanelavoSsoSessions } from "./session";

const AUTHORIZATION_ENDPOINT = `${PANELAVO_SSO_ISSUER}/sso/authorize`;
const TOKEN_ENDPOINT = `${PANELAVO_SSO_ISSUER}/sso/token`;
const JWKS_ENDPOINT = `${PANELAVO_SSO_ISSUER}/sso/jwks`;
const TRANSACTION_SECONDS = 10 * 60;
// Only a website page (optionally one section) may follow a Cloud sign-in.
const RETURN_PATH =
  /^\/sites\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?:\/[a-z][a-z-]{0,39})?$/;

/** A Cloud-requested landing page, or undefined when it is not allowed. */
export function panelavoReturnPath(value: string | null | undefined) {
  return typeof value === "string" && RETURN_PATH.test(value) ? value : undefined;
}
const SERVER_LIST_SCOPE = "panelavo:servers:read";
const SERVER_LABEL_SCOPE = "panelavo:servers:labels";
const SERVER_LIST_TOKEN = /^psl_[A-Za-z0-9_-]{43}$/;
const SERVER_LIST_MAX_AGE_MS = 12 * 60 * 60 * 1000;

type IdClaims = {
  iss: string;
  aud: string;
  sub: string;
  nonce: string;
  iat: number;
  exp: number;
  auth_time?: number;
  panelavo_user_id: string;
  panelavo_installation_id: string;
  panelavo_connection_id: string;
  panelavo_mcp_client_id: string;
  preferred_username?: string;
};

export class PanelavoSsoConnectionError extends AppError {
  constructor(public readonly connectionId: string) {
    super("FORBIDDEN", "This Panelavo connection is no longer active.", 403);
  }
}

function opaque() {
  return randomBytes(32).toString("base64url");
}

function nativeConfiguration() {
  const domain = getPanelPublicDomain();
  if (!domain)
    throw new AppError(
      "INTERNAL_ERROR",
      "Configure a verified public Panelavo address before using Panelavo login.",
      503,
    );
  return {
    origin: `https://${domain}`,
    redirectUri: `https://${domain}/api/auth/panelavo/callback`,
  };
}

async function installationId() {
  return getOrCreateInstallationId();
}

export async function beginPanelavoSso(input: {
  intent: "login" | "link";
  localUser?: CloudPanelUser;
  connectionId?: string;
  context?: {
    id: string;
    userId: string;
    connectionId?: string;
  };
  returnPath?: string;
}) {
  if (input.intent === "link" && !input.localUser)
    throw new AppError(
      "FORBIDDEN",
      "Sign in locally before linking Panelavo.",
      403,
    );
  const config = nativeConfiguration();
  const installation = await installationId();
  const state = opaque();
  const nonce = opaque();
  const verifier = opaque();
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
  const expectedUserId =
    input.context?.userId ??
    (input.localUser ? String(input.localUser.id) : undefined);
  const connectionId = input.context?.connectionId ?? input.connectionId;
  await savePanelavoSsoTransaction(state, {
    nonce,
    verifier,
    intent: input.intent,
    nativeOrigin: config.origin,
    installationId: installation,
    ...(expectedUserId ? { localUserId: expectedUserId } : {}),
    ...(input.localUser ? { localUsername: input.localUser.username } : {}),
    ...(input.context ? { contextId: input.context.id } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(input.intent === "login" && panelavoReturnPath(input.returnPath)
      ? { returnPath: input.returnPath }
      : {}),
    expiresAt: Date.now() + TRANSACTION_SECONDS * 1000,
  });
  const params = new URLSearchParams({
    response_type: "code",
    scope: `openid ${SERVER_LIST_SCOPE} ${SERVER_LABEL_SCOPE}`,
    client_id: config.origin,
    redirect_uri: config.redirectUri,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    panelavo_installation_id: installation,
    ...(expectedUserId ? { panelavo_user_id: expectedUserId } : {}),
    ...(connectionId ? { panelavo_connection_id: connectionId } : {}),
  });
  return {
    authorizationUrl: `${AUTHORIZATION_ENDPOINT}?${params}`,
    state,
    maxAge: TRANSACTION_SECONDS,
  };
}

function decodeJson(value: string) {
  try {
    return JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login returned an invalid identity.",
      403,
    );
  }
}

async function verifyIdToken(
  token: string,
  transaction: PanelavoSsoTransaction,
  fetcher: typeof fetch,
): Promise<IdClaims> {
  const parts = token.split(".");
  if (parts.length !== 3)
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login returned an invalid identity.",
      403,
    );
  const header = decodeJson(parts[0]);
  if (header.alg !== "RS256" || typeof header.kid !== "string")
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login returned an invalid identity.",
      403,
    );
  const response = await fetcher(JWKS_ENDPOINT, {
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
    headers: { accept: "application/json" },
  });
  if (!response.ok)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "Panelavo login could not be verified.",
      503,
    );
  const body = (await response.json()) as {
    keys?: Array<Record<string, unknown>>;
  };
  const jwk = body.keys?.find((key) => key.kid === header.kid);
  if (!jwk || jwk.kty !== "RSA")
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login returned an unknown signing key.",
      403,
    );
  const authentic = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"),
    createPublicKey({
      key: jwk as import("node:crypto").JsonWebKey,
      format: "jwk",
    }),
    Buffer.from(parts[2], "base64url"),
  );
  if (!authentic)
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login signature is invalid.",
      403,
    );
  const claims = decodeJson(parts[1]) as Partial<IdClaims>;
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.iss !== PANELAVO_SSO_ISSUER ||
    claims.aud !== transaction.nativeOrigin ||
    claims.nonce !== transaction.nonce ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    !Number.isSafeInteger(claims.iat) ||
    claims.iat! > now + 60 ||
    claims.iat! < now - 10 * 60 ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp! <= now ||
    claims.exp! > now + 10 * 60 ||
    (claims.auth_time !== undefined &&
      (!Number.isSafeInteger(claims.auth_time) ||
        claims.auth_time > now + 60)) ||
    typeof claims.panelavo_user_id !== "string" ||
    typeof claims.panelavo_installation_id !== "string" ||
    typeof claims.panelavo_connection_id !== "string" ||
    typeof claims.panelavo_mcp_client_id !== "string"
  )
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login identity checks failed.",
      403,
    );
  return claims as IdClaims;
}

async function exchangeCode(
  code: string,
  transaction: PanelavoSsoTransaction,
  fetcher: typeof fetch,
) {
  const redirectUri = `${transaction.nativeOrigin}/api/auth/panelavo/callback`;
  const response = await fetcher(TOKEN_ENDPOINT, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: transaction.nativeOrigin,
      redirect_uri: redirectUri,
      code_verifier: transaction.verifier,
    }),
  });
  const body = (await response.json().catch(() => null)) as {
    id_token?: unknown;
    panelavo_server_list_token?: unknown;
    panelavo_server_list_expires_at?: unknown;
  } | null;
  if (!response.ok || typeof body?.id_token !== "string")
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login could not be completed.",
      403,
    );
  const claims = await verifyIdToken(body.id_token, transaction, fetcher);
  return {
    claims,
    serverListToken: body.panelavo_server_list_token,
    serverListExpiresAt: body.panelavo_server_list_expires_at,
  };
}

function parseServerListCredential(input: {
  serverListToken?: unknown;
  serverListExpiresAt?: unknown;
}) {
  const token = input.serverListToken;
  const expiresAt = input.serverListExpiresAt;
  const hasCredential = token !== undefined || expiresAt !== undefined;
  if (
    hasCredential &&
    (!SERVER_LIST_TOKEN.test(String(token ?? "")) ||
      !Number.isSafeInteger(expiresAt) ||
      Number(expiresAt) <= Date.now() ||
      Number(expiresAt) > Date.now() + SERVER_LIST_MAX_AGE_MS)
  )
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login returned an invalid server-list authorization.",
      403,
    );
  return hasCredential
    ? { token: String(token), expiresAt: Number(expiresAt) }
    : null;
}

async function liveLocalUser(username: string, expectedId: string) {
  const cloudPanel: CloudPanelSession = {
    cookies: {},
    usernameHint: username,
    userId: expectedId,
    cliAuthenticated: true,
  };
  const user = await getCloudPanelClient().getCurrentUser(cloudPanel);
  if (String(user.id) !== expectedId || user.status === false)
    throw new AppError(
      "FORBIDDEN",
      "The linked local account has changed. Sign in locally and link it again.",
      403,
    );
  return { cloudPanel, user };
}

export async function completePanelavoSso(
  input: { code: string; state: string; cookieState?: string },
  fetcher: typeof fetch = fetch,
) {
  if (!input.cookieState || input.cookieState !== input.state)
    throw new AppError("FORBIDDEN", "Panelavo login state is invalid.", 403);
  const transaction = await consumePanelavoSsoTransaction(input.state);
  if (!transaction)
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login has expired or was already used.",
      403,
    );
  if (nativeConfiguration().origin !== transaction.nativeOrigin)
    throw new AppError(
      "FORBIDDEN",
      "The Panelavo server address changed during login.",
      403,
    );
  const exchanged = await exchangeCode(input.code, transaction, fetcher);
  const claims = exchanged.claims;
  if (
    claims.panelavo_installation_id !== transaction.installationId ||
    (transaction.localUserId &&
      claims.panelavo_user_id !== transaction.localUserId) ||
    (transaction.connectionId &&
      claims.panelavo_connection_id !== transaction.connectionId)
  )
    throw new AppError(
      "FORBIDDEN",
      "Panelavo login does not match this local account.",
      403,
    );

  let link: PanelavoSsoLink | null;
  const grant = await findActiveMcpCloudInterfaceGrant(
    claims.panelavo_mcp_client_id,
    claims.panelavo_user_id,
  );
  if (!grant)
    throw new PanelavoSsoConnectionError(claims.panelavo_connection_id);
  const grantId = grant.id;
  if (transaction.intent === "link") {
    if (!transaction.localUserId || !transaction.localUsername)
      throw new AppError("FORBIDDEN", "The local link proof is missing.", 403);
    await liveLocalUser(transaction.localUsername, transaction.localUserId);
    link = await savePanelavoSsoLink({
      subject: claims.sub,
      installationId: claims.panelavo_installation_id,
      localUserId: claims.panelavo_user_id,
      localUsername: transaction.localUsername,
      connectionId: claims.panelavo_connection_id,
      mcpClientId: claims.panelavo_mcp_client_id,
      grantId,
      ...(claims.preferred_username
        ? { cloudUsername: claims.preferred_username }
        : {}),
    });
  } else {
    link = await findPanelavoSsoLink({
      issuer: claims.iss,
      subject: claims.sub,
      installationId: claims.panelavo_installation_id,
      localUserId: claims.panelavo_user_id,
      connectionId: claims.panelavo_connection_id,
    });
    // Connecting this server to Panelavo Cloud already made the local user
    // sign in here and approve this exact grant for this connection, which
    // proves the same ownership as linking from My profile. The first Cloud
    // sign-in therefore links itself, unless the user removed that link.
    if (!link && !(await isPanelavoSsoGrantUnlinked(grantId))) {
      await liveLocalUser(grant.username, claims.panelavo_user_id);
      link = await savePanelavoSsoLink({
        subject: claims.sub,
        installationId: claims.panelavo_installation_id,
        localUserId: claims.panelavo_user_id,
        localUsername: grant.username,
        connectionId: claims.panelavo_connection_id,
        mcpClientId: claims.panelavo_mcp_client_id,
        grantId,
        ...(claims.preferred_username
          ? { cloudUsername: claims.preferred_username }
          : {}),
      });
    }
    if (!link)
      throw new AppError(
        "FORBIDDEN",
        "This Panelavo account is not linked yet. Sign in locally, then link Panelavo from your profile.",
        403,
      );
    if (
      link.mcpClientId !== claims.panelavo_mcp_client_id ||
      link.grantId !== grantId
    ) {
      const reboundLinkId = link.id;
      await liveLocalUser(link.localUsername, link.localUserId);
      link = await rebindPanelavoSsoLinkCredential({
        id: link.id,
        issuer: claims.iss,
        subject: claims.sub,
        installationId: claims.panelavo_installation_id,
        localUserId: claims.panelavo_user_id,
        connectionId: claims.panelavo_connection_id,
        previousMcpClientId: link.mcpClientId,
        previousGrantId: link.grantId,
        mcpClientId: claims.panelavo_mcp_client_id,
        grantId,
      });
      if (!link)
        throw new AppError(
          "FORBIDDEN",
          "This Panelavo connection changed during login. Try again.",
          403,
        );
      await revokePanelavoSsoSessions(reboundLinkId);
    }
    if (!(await isMcpCloudInterfaceGrantActive(link.grantId, link.localUserId)))
      throw new PanelavoSsoConnectionError(link.connectionId);
  }
  const live = await liveLocalUser(link.localUsername, link.localUserId);
  const serverListCredential = parseServerListCredential(exchanged);
  if (serverListCredential) {
    link =
      (await savePanelavoServerListCredential(
        link.id,
        link.localUserId,
        serverListCredential,
      )) ?? link;
  }
  return { transaction, claims, link, ...live };
}

export async function resolvePanelavoSsoLinkSession(
  link: PanelavoSsoLink,
  expected: {
    userId: string;
    installationId: string;
    connectionId?: string;
    grantId?: string;
  },
) {
  if (
    link.localUserId !== expected.userId ||
    link.installationId !== expected.installationId ||
    (expected.connectionId && link.connectionId !== expected.connectionId) ||
    (expected.grantId && link.grantId !== expected.grantId)
  )
    return null;
  if (!(await isMcpCloudInterfaceGrantActive(link.grantId, link.localUserId)))
    return null;
  return liveLocalUser(link.localUsername, link.localUserId).catch(() => null);
}
