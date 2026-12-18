const IDENTIFIER = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const EMAIL = /^[a-z0-9][a-z0-9._+-]*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export function normalizeUsername(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isValidUsername(value) {
  const username = normalizeUsername(value);
  return username.length >= 3 && username.length <= 64 && (IDENTIFIER.test(username) || EMAIL.test(username));
}

export function isValidPassword(value) {
  return typeof value === "string" && value.length >= 12 && value.length <= 128;
}

// Strong sign-in: an authenticator app or at least one passkey.
export function hasStrongAuth(account) {
  return Boolean(account?.mfa?.encryptedSecret || account?.passkeys?.length);
}

export function publicAccount(account) {
  return {
    id: account.id,
    username: account.username,
    displayName: account.displayName,
    role: account.role,
    createdAt: account.createdAt,
    mfaEnabled: Boolean(account.mfa?.encryptedSecret),
    passkeys: (account.passkeys ?? []).map(({ id, name, synced, createdAt, lastUsedAt }) => ({ id, name, synced, createdAt, lastUsedAt })),
  };
}

// The server's own nickname, set in its panel and read by the background sync.
// Panelavo Cloud keeps no names of its own: the old per-account labels are retired.
export function readNickname(value) {
  if (typeof value !== "string") return null;
  const nickname = value.trim().slice(0, 80);
  return nickname && !/[\u0000-\u001f\u007f]/.test(nickname) ? nickname : null;
}

export function sanitizeConnection(connection) {
  const origin = typeof connection.origin === "string" ? connection.origin : connection.panelOrigin;
  const remoteUser = connection.remoteUser && typeof connection.remoteUser === "object" ? {
    id: connection.remoteUser.id,
    username: connection.remoteUser.username,
    panelRole: connection.remoteUser.panelRole,
  } : null;
  const state = ["online", "offline", "panel_down", "certificate"].includes(connection.state) ? connection.state : null;
  return {
    id: connection.id,
    accountId: connection.accountId,
    origin: origin ?? null,
    installationId: connection.installationId ?? null,
    serverIp: connection.serverIp ?? null,
    region: connection.region ?? null,
    nickname: readNickname(connection.nickname),
    version: connection.version ?? null,
    remoteUser,
    connectedAt: connection.connectedAt ?? null,
    lastCheckedAt: connection.lastCheckedAt ?? null,
    status: connection.status === "disconnected" ? "disconnected" : connection.status === "reauthorize" ? "reauthorize" : "active",
    aiAccess: connection.aiAccess !== false,
    // A disconnected server the owner deleted: kept for history, left out of lists.
    removedAt: connection.status === "disconnected" ? connection.removedAt ?? null : null,
    // What the ten-minute background sync stored; list pages show it like the server page does.
    state,
    stateCheckedAt: state ? connection.stateCheckedAt ?? null : null,
    uptime: connection.uptime && typeof connection.uptime === "object" ? connection.uptime : null,
  };
}

export function sanitizeInstallation(installation) {
  return {
    id: installation.id,
    clientId: installation.clientId,
    serverIp: installation.serverIp ?? null,
    region: installation.region ?? null,
    version: installation.version,
    status: installation.status,
    registeredAt: installation.registeredAt,
    lastSeenAt: installation.lastReportAt ?? null,
    disconnectedAt: installation.disconnectedAt ?? null,
    removedAt: installation.removedAt ?? null,
  };
}
