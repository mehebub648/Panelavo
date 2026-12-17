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

export function normalizeConnectionLabel(value) {
  if (typeof value !== "string") return undefined;
  const label = value.trim();
  if (label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) return undefined;
  return label || null;
}

export function sanitizeConnection(connection) {
  const origin = typeof connection.origin === "string" ? connection.origin : connection.panelOrigin;
  const remoteUser = connection.remoteUser && typeof connection.remoteUser === "object" ? {
    id: connection.remoteUser.id,
    username: connection.remoteUser.username,
    panelRole: connection.remoteUser.panelRole,
  } : null;
  return {
    id: connection.id,
    accountId: connection.accountId,
    origin: origin ?? null,
    installationId: connection.installationId ?? null,
    serverIp: connection.serverIp ?? null,
    region: connection.region ?? null,
    label: normalizeConnectionLabel(connection.label) ?? null,
    version: connection.version ?? null,
    remoteUser,
    connectedAt: connection.connectedAt ?? null,
    lastCheckedAt: connection.lastCheckedAt ?? null,
    status: connection.status === "disconnected" ? "disconnected" : connection.status === "reauthorize" ? "reauthorize" : "active",
    aiAccess: connection.aiAccess !== false,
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
  };
}
