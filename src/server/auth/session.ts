import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { readFile, writeFile, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { cookies, headers } from "next/headers";
import type { CloudPanelSession, CloudPanelUser } from "@/types/cloudpanel";
import { getSecuritySettings } from "@/server/settings/store";
import { AppError } from "@/server/cloudpanel/errors";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  CLOUD_INTERFACE_SESSION_COOKIE,
} from "@/lib/cloud-interface-cookie";

const COOKIE_NAME = "server_panel_session";
export interface SessionRecord {
  cloudPanel: CloudPanelSession;
  user?: CloudPanelUser;
  twoFactorPending?: boolean;
  expiresAt: number;
  createdAt?: number;
  lastSeenAt?: number;
  address?: string;
  userAgent?: string;
  cloudInterfaceId?: string;
  cloudInterfaceUserId?: string;
  panelavoSsoLinkId?: string;
  passkeyId?: string;
  panelavoSsoPending?: {
    linkId: string;
    contextId?: string;
    connectionId?: string;
    returnPath?: string;
  };
}

export const TWO_FACTOR_CHALLENGE_SECONDS = 10 * 60;

// Sessions live in a process-global map (survives Next.js module reloads) and
// are mirrored to disk so they survive process restarts (pm2 reload, deploy,
// reboot). Without this, every restart would sign every user out.
const globalSessions = globalThis as typeof globalThis & {
  __panelSessions?: Map<string, SessionRecord>;
  __panelSessionsLoaded?: boolean;
  __panelSessionsLoading?: Promise<void>;
  __panelSessionsSaving?: Promise<void>;
  __panelSessionsLastPersist?: number;
};
const sessions = (globalSessions.__panelSessions ??= new Map<
  string,
  SessionRecord
>());
const SESSION_FILE = join(process.cwd(), ".data", "sessions.json");
const DATA_DIR = join(process.cwd(), ".data");
const PERSIST_THROTTLE_MS = 10_000;

async function ensureLoaded() {
  if (globalSessions.__panelSessionsLoaded) return;
  if (!globalSessions.__panelSessionsLoading) {
    globalSessions.__panelSessionsLoading = (async () => {
      try {
        const parsed = JSON.parse(
          await readFile(SESSION_FILE, "utf8"),
        ) as Record<string, SessionRecord>;
        for (const [key, value] of Object.entries(parsed)) {
          if (value?.expiresAt > Date.now()) sessions.set(key, value);
        }
      } catch {
        // No persisted sessions yet, or the file is unreadable — start empty.
      }
      globalSessions.__panelSessionsLoaded = true;
    })();
  }
  await globalSessions.__panelSessionsLoading;
}

// Serialize snapshots and atomic replacement across module reloads, so an old
// write can never overwrite a newer revocation.
async function saveSessions() {
  globalSessions.__panelSessionsLastPersist = Date.now();
  const operation = (
    globalSessions.__panelSessionsSaving ?? Promise.resolve()
  ).then(async () => {
    const tmp = `${SESSION_FILE}.${randomUUID()}.tmp`;
    try {
      await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(Object.fromEntries(sessions)), {
        mode: 0o600,
      });
      await rename(tmp, SESSION_FILE);
    } catch {
      // Allow the next request to retry; memory remains authoritative.
      globalSessions.__panelSessionsLastPersist = 0;
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  });
  globalSessions.__panelSessionsSaving = operation;
  await operation;
}

// updateSession runs on every authenticated request, so its writes are
// throttled to avoid per-request disk I/O; create/destroy persist immediately.
async function persistThrottled() {
  const now = Date.now();
  if (
    now - (globalSessions.__panelSessionsLastPersist ?? 0) <
    PERSIST_THROTTLE_MS
  )
    return;
  await saveSessions();
}

const developmentSecret = randomBytes(32).toString("hex");

async function maxAge() {
  return (await getSecuritySettings()).sessionLifetimeMinutes * 60;
}
function sessionSecret() {
  const value = process.env.SESSION_SECRET;
  if (value && value.length >= 32) return value;
  if (process.env.NODE_ENV === "production")
    throw new Error(
      "SESSION_SECRET must contain at least 32 characters in production.",
    );
  return value || developmentSecret;
}

export function appSecret() {
  return sessionSecret();
}

function sign(id: string) {
  return createHmac("sha256", sessionSecret()).update(id).digest("base64url");
}
function tokenFor(id: string) {
  return `${id}.${sign(id)}`;
}
function idFromToken(token?: string) {
  if (!token) return null;
  const [id, signature] = token.split(".");
  if (!id || !signature) return null;
  const expected = Buffer.from(sign(id));
  const received = Buffer.from(signature);
  return expected.length === received.length &&
    timingSafeEqual(expected, received)
    ? id
    : null;
}

type SessionCookieJar = {
  get(name: string): { value: string } | undefined;
  set(
    name: string,
    value: string,
    options: {
      httpOnly: boolean;
      secure: boolean;
      sameSite: "strict" | "none";
      partitioned?: boolean;
      path: string;
      maxAge: number;
    },
  ): void;
};

function hasCloudSessionBoundary(jar: SessionCookieJar) {
  return Boolean(
    jar.get(CLOUD_INTERFACE_CONTEXT_COOKIE)?.value ||
      jar.get(CLOUD_INTERFACE_SESSION_COOKIE)?.value,
  );
}

async function cloudInterfaceContext(jar: SessionCookieJar) {
  const token = jar.get(CLOUD_INTERFACE_CONTEXT_COOKIE)?.value;
  if (!token) return null;
  const { resolveCloudInterfaceContext } = await import(
    "@/server/cloud-interface/context"
  );
  return resolveCloudInterfaceContext(token);
}

export async function assertCloudInterfaceAuthenticationAllowed() {
  const jar = (await cookies()) as SessionCookieJar;
  if (!hasCloudSessionBoundary(jar)) return;
  if (!(await cloudInterfaceContext(jar)))
    throw new AppError(
      "FORBIDDEN",
      "Approve this Panelavo Cloud connection before signing in.",
      403,
    );
}

function normalizedUsername(value: string | undefined) {
  return value?.trim().toLowerCase();
}

function sessionMatchesCloudContext(
  record: SessionRecord,
  context: { id: string; userId: string; username: string },
) {
  if (
    record.cloudInterfaceId !== context.id ||
    record.cloudInterfaceUserId !== context.userId
  )
    return false;
  if (record.twoFactorPending)
    return (
      normalizedUsername(record.cloudPanel.usernameHint) ===
      normalizedUsername(context.username)
    );
  return record.user?.id === context.userId;
}

function sweepExpiredSessions(now: number) {
  for (const [id, record] of sessions) {
    if (record.expiresAt < now) sessions.delete(id);
  }
}

// Production traffic reaches the loopback-only process through Nginx. Trust
// its forwarded scheme for the Secure flag; local development and an explicit
// SSH recovery tunnel remain usable without weakening the public TLS boundary.
async function isSecureRequest(): Promise<boolean> {
  try {
    const incoming = await headers();
    const proto = incoming.get("x-forwarded-proto");
    if (proto?.split(",")[0].trim() === "https") return true;
    const host = incoming.get("host")?.split(":")[0]?.toLowerCase();
    // A production-domain cookie must stay Secure even if a proxy is
    // misconfigured and omits the scheme header. Only an explicit loopback
    // SSH recovery session may use a non-Secure cookie.
    return (
      process.env.NODE_ENV === "production" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(host ?? "")
    );
  } catch {
    return process.env.NODE_ENV === "production";
  }
}

export async function createSession(
  record: Omit<SessionRecord, "expiresAt">,
  options: { maxAgeSeconds?: number; cookieScope?: "normal" } = {},
) {
  await ensureLoaded();
  const now = Date.now();
  // Abandoned sessions (cookie expired, user never returns) are otherwise only
  // evicted on a same-id lookup, so the in-memory map grows without bound.
  sweepExpiredSessions(now);
  const jar = (await cookies()) as SessionCookieJar;
  const inCloudFrame =
    options.cookieScope !== "normal" && hasCloudSessionBoundary(jar);
  const context = inCloudFrame ? await cloudInterfaceContext(jar) : null;
  if (inCloudFrame && !context)
    throw new AppError(
      "FORBIDDEN",
      "Approve this Panelavo Cloud connection before signing in.",
      403,
    );
  if (context) {
    if (record.twoFactorPending) {
      if (
        normalizedUsername(record.cloudPanel.usernameHint) !==
        normalizedUsername(context.username)
      )
        throw new AppError(
          "FORBIDDEN",
          "This login does not match the connected account.",
          403,
        );
    } else if (record.user?.id !== context.userId) {
      throw new AppError(
        "FORBIDDEN",
        "This login does not match the connected account.",
        403,
      );
    }
  }
  const id = randomBytes(32).toString("base64url");
  const incoming = await headers();
  const configuredAge = await maxAge();
  const age = options.maxAgeSeconds
    ? Math.min(configuredAge, options.maxAgeSeconds)
    : configuredAge;
  const effectiveAge = context
    ? Math.min(age, Math.floor((context.expiresAt - now) / 1000))
    : age;
  if (effectiveAge <= 0)
    throw new AppError(
      "SESSION_EXPIRED",
      "The Panelavo Cloud connection has expired.",
      401,
    );
  sessions.set(id, {
    ...record,
    createdAt: now,
    lastSeenAt: now,
    // Nginx overwrites X-Real-IP; a client can prefill X-Forwarded-For.
    address:
      incoming.get("x-real-ip")?.trim() ||
      incoming.get("x-forwarded-for")?.split(",").at(-1)?.trim(),
    userAgent: incoming.get("user-agent")?.slice(0, 300),
    expiresAt: now + effectiveAge * 1000,
    cloudInterfaceId: context?.id,
    cloudInterfaceUserId: context?.userId,
  });
  if (context)
    jar.set(CLOUD_INTERFACE_SESSION_COOKIE, tokenFor(id), {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      partitioned: true,
      path: "/",
      maxAge: effectiveAge,
    });
  else
    jar.set(COOKIE_NAME, tokenFor(id), {
      httpOnly: true,
      secure: await isSecureRequest(),
      sameSite: "strict",
      path: "/",
      maxAge: effectiveAge,
    });
  await saveSessions();
  return id;
}

export async function getSession(options: { allowPending?: boolean } = {}) {
  await ensureLoaded();
  const jar = (await cookies()) as SessionCookieJar;
  const inCloudFrame = hasCloudSessionBoundary(jar);
  const context = inCloudFrame ? await cloudInterfaceContext(jar) : null;
  if (inCloudFrame && !context) return null;
  const id = idFromToken(
    jar.get(context ? CLOUD_INTERFACE_SESSION_COOKIE : COOKIE_NAME)?.value,
  );
  if (!id) return null;
  const record = sessions.get(id);
  if (
    !record ||
    record.expiresAt < Date.now() ||
    (context && !sessionMatchesCloudContext(record, context)) ||
    (record.twoFactorPending && !options.allowPending)
  ) {
    sessions.delete(id);
    return null;
  }
  if (record.panelavoSsoLinkId) {
    const { isPanelavoSsoLinkActive } = await import("./panelavo-sso-store");
    const ownerId = record.user?.id ?? record.cloudPanel.userId;
    if (
      !ownerId ||
      !(await isPanelavoSsoLinkActive(record.panelavoSsoLinkId, String(ownerId)))
    ) {
      sessions.delete(id);
      return null;
    }
  }
  if (record.passkeyId) {
    const { isPasskeyActive } = await import("./passkeys");
    const ownerId = record.user?.id ?? record.cloudPanel.userId;
    if (!ownerId || !(await isPasskeyActive(record.passkeyId, String(ownerId)))) {
      sessions.delete(id);
      return null;
    }
  }
  return { id, record };
}

export async function updateSession(id: string, patch: Partial<SessionRecord>) {
  await ensureLoaded();
  if (sessions.has(id)) {
    const age = await maxAge();
    const current = sessions.get(id);
    if (!current) return;
    sessions.set(id, {
      ...current,
      ...patch,
      lastSeenAt: Date.now(),
      expiresAt: Date.now() + age * 1000,
    });
    await persistThrottled();
  }
}

export type PublicSession = {
  id: string;
  current: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  address?: string;
  userAgent?: string;
};

export async function listUserSessions(username: string, currentId: string) {
  await ensureLoaded();
  sweepExpiredSessions(Date.now());
  return [...sessions.entries()]
    .filter(
      ([, record]) =>
        (
          record.user?.username || record.cloudPanel.usernameHint
        )?.toLowerCase() === username.toLowerCase(),
    )
    .map(([id, record]): PublicSession => ({
      id,
      current: id === currentId,
      createdAt: record.createdAt ?? record.lastSeenAt ?? Date.now(),
      lastSeenAt: record.lastSeenAt ?? record.createdAt ?? Date.now(),
      expiresAt: record.expiresAt,
      address: record.address,
      userAgent: record.userAgent,
    }))
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

export async function revokeUserSession(
  username: string,
  id: string,
  currentId: string,
) {
  await ensureLoaded();
  if (id === currentId)
    throw new Error("Use sign out to end the current session.");
  const record = sessions.get(id);
  const owner = record?.user?.username || record?.cloudPanel.usernameHint;
  if (record && owner?.toLowerCase() === username.toLowerCase())
    sessions.delete(id);
  await saveSessions();
}

async function revokeMatchingSessions(username: string, currentId?: string) {
  await ensureLoaded();
  for (const [id, record] of sessions) {
    const owner = record.user?.username || record.cloudPanel.usernameHint;
    if (id !== currentId && owner?.toLowerCase() === username.toLowerCase())
      sessions.delete(id);
  }
  await saveSessions();
}

export function revokeOtherUserSessions(username: string, currentId: string) {
  return revokeMatchingSessions(username, currentId);
}

export function revokeAllUserSessions(username: string) {
  return revokeMatchingSessions(username);
}

export async function revokePanelavoSsoSessions(linkId: string) {
  await ensureLoaded();
  for (const [id, record] of sessions)
    if (record.panelavoSsoLinkId === linkId) sessions.delete(id);
  await saveSessions();
}

export async function revokePasskeySessions(passkeyId: string) {
  await ensureLoaded();
  for (const [id, record] of sessions)
    if (record.passkeyId === passkeyId) sessions.delete(id);
  await saveSessions();
}

export async function destroySession() {
  await ensureLoaded();
  const jar = (await cookies()) as SessionCookieJar;
  if (hasCloudSessionBoundary(jar)) {
    await discardCloudInterfaceSession(jar);
    return;
  }
  const id = idFromToken(jar.get(COOKIE_NAME)?.value);
  if (id) sessions.delete(id);
  jar.set(COOKIE_NAME, "", {
    httpOnly: true,
    secure: await isSecureRequest(),
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
  await saveSessions();
}

export async function discardCloudInterfaceSession(
  providedJar?: SessionCookieJar,
) {
  await ensureLoaded();
  const jar = providedJar ?? ((await cookies()) as SessionCookieJar);
  const id = idFromToken(jar.get(CLOUD_INTERFACE_SESSION_COOKIE)?.value);
  if (id) sessions.delete(id);
  jar.set(CLOUD_INTERFACE_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    partitioned: true,
    path: "/",
    maxAge: 0,
  });
  await saveSessions();
}

export function clearSessionStoreForTests() {
  sessions.clear();
  globalSessions.__panelSessionsLoaded = false;
  globalSessions.__panelSessionsLoading = undefined;
  globalSessions.__panelSessionsSaving = undefined;
  globalSessions.__panelSessionsLastPersist = 0;
}
