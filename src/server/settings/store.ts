import { jsonStore } from "@/server/storage/json-store";
import {
  isExpiryDate,
  type ServerExpiryLevel,
} from "@/lib/server-expiry";

// Panel-wide settings. Environment values seed fresh/manual deployments;
// persisted values remain authoritative after an operator changes them.

type StoredSettings = {
  baseDomain?: string;
  addressMode?: AddressMode;
  updateRepository?: string;
  security?: Partial<SecuritySettings>;
  server?: Partial<ServerProfileInput>;
  /** What Panelavo Cloud last said about this server: its label and IP-estimated location. */
  cloudServer?: { label?: string | null; region?: string | null };
  /** The expiry alert last sent, so each threshold notifies once per date. */
  serverExpiryAlert?: { expiresOn: string; level: ServerExpiryLevel };
};

/** How operators tell this server apart from their others. */
export type ServerProfileInput = {
  nickname: string;
  /** YYYY-MM-DD the server is paid until, or "" when not tracked. */
  expiresOn: string;
  /** Where the server physically is, typed by an operator; "" uses Cloud's estimate. */
  location: string;
};

export type ServerProfile = ServerProfileInput & {
  /** Retired Panelavo Cloud label, or "". Not shown: the nickname is the server's name. */
  cloudLabel: string;
  /** Panelavo Cloud's IP-based location estimate, or "". */
  cloudLocation: string;
};

/** The name and location to show. The nickname is set only here; Cloud shows it too. */
export function serverDisplayIdentity(profile: ServerProfile) {
  return {
    nickname: profile.nickname,
    location: profile.location || profile.cloudLocation,
    locationEstimated: !profile.location && Boolean(profile.cloudLocation),
  };
}

export type SecuritySettings = {
  sessionLifetimeMinutes: number;
  passwordMinLength: number;
  requireUppercase: boolean;
  requireLowercase: boolean;
  requireNumber: boolean;
  requireSymbol: boolean;
};

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  sessionLifetimeMinutes: 60,
  passwordMinLength: 12,
  requireUppercase: false,
  requireLowercase: false,
  requireNumber: false,
  requireSymbol: false,
};

export type PanelSettings = {
  baseDomain: string;
  addressMode: AddressMode;
  updateRepository: string;
};

export type AddressMode = "sslip" | "custom";

const store = jsonStore<StoredSettings>(
  "panel-settings.json",
  () => ({}),
  (value) =>
    value && typeof value === "object" ? (value as StoredSettings) : {},
);

export async function getPanelSettings(): Promise<PanelSettings> {
  const stored = await store.load();
  const baseDomain =
    stored.baseDomain ||
    process.env.PANEL_BASE_DOMAIN?.trim().toLowerCase() ||
    "";
  return {
    baseDomain,
    addressMode:
      stored.addressMode === "sslip" || stored.addressMode === "custom"
        ? stored.addressMode
        : process.env.PANEL_ADDRESS_MODE === "sslip" || process.env.PANEL_ADDRESS_MODE === "custom"
          ? process.env.PANEL_ADDRESS_MODE
        : baseDomain === "sslip.io"
          ? "sslip"
          : "custom",
    updateRepository:
      stored.updateRepository ||
      process.env.PANEL_UPDATE_REPOSITORY?.trim() ||
      "",
  };
}

export async function getBaseDomain(): Promise<string> {
  return (await getPanelSettings()).baseDomain;
}

export async function setBaseDomain(baseDomain: string) {
  return setAddressSettings(
    baseDomain.trim().toLowerCase() === "sslip.io" ? "sslip" : "custom",
    baseDomain,
  );
}

export async function setAddressSettings(
  addressMode: AddressMode,
  baseDomain: string,
) {
  await store.mutate((stored) => {
    stored.addressMode = addressMode;
    stored.baseDomain =
      addressMode === "sslip" ? "sslip.io" : baseDomain.trim().toLowerCase();
  });
}

export async function setUpdateRepository(updateRepository: string) {
  await store.mutate((stored) => {
    stored.updateRepository = updateRepository.trim();
  });
}

export async function getServerProfile(): Promise<ServerProfile> {
  const stored = await store.load();
  const { nickname, expiresOn, location } = stored.server ?? {};
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    nickname: text(nickname),
    expiresOn:
      typeof expiresOn === "string" && isExpiryDate(expiresOn) ? expiresOn : "",
    location: text(location),
    cloudLabel: text(stored.cloudServer?.label),
    cloudLocation: text(stored.cloudServer?.region),
  };
}

/** Remembers this server's Cloud label and location; unchanged values are not rewritten. */
export async function recordCloudServerIdentity(value: {
  label: string | null;
  region: string | null;
}) {
  await store.mutate((stored) => {
    const label = value.label?.trim() || null;
    const region = value.region?.trim() || null;
    if (
      (stored.cloudServer?.label ?? null) === label &&
      (stored.cloudServer?.region ?? null) === region
    )
      return;
    stored.cloudServer = { label, region };
  });
}

export async function setServerProfile(value: ServerProfileInput) {
  await store.mutate((stored) => {
    stored.server = { ...stored.server, ...value };
  });
  return getServerProfile();
}

/**
 * Records `level` as alerted for the current expiry date and reports whether
 * it is new, so the scheduler notifies once per threshold and renewal.
 */
export async function claimServerExpiryAlert(
  expiresOn: string,
  level: ServerExpiryLevel,
) {
  const order: ServerExpiryLevel[] = ["ok", "warning", "critical", "expired"];
  let fresh = false;
  await store.mutate((stored) => {
    const previous =
      stored.serverExpiryAlert?.expiresOn === expiresOn
        ? stored.serverExpiryAlert.level
        : "ok";
    if (order.indexOf(level) > order.indexOf(previous)) {
      stored.serverExpiryAlert = { expiresOn, level };
      fresh = true;
    }
  });
  return fresh;
}

export async function getSecuritySettings(): Promise<SecuritySettings> {
  const stored = await store.load();
  const value = stored.security ?? {};
  const seededSeconds = Number(process.env.SESSION_MAX_AGE_SECONDS ?? 3600);
  const seededMinutes = Number.isFinite(seededSeconds)
    ? Math.max(15, Math.min(10_080, Math.round(seededSeconds / 60)))
    : DEFAULT_SECURITY_SETTINGS.sessionLifetimeMinutes;
  return {
    sessionLifetimeMinutes:
      Number.isInteger(value.sessionLifetimeMinutes) &&
      Number(value.sessionLifetimeMinutes) >= 15 &&
      Number(value.sessionLifetimeMinutes) <= 10_080
        ? Number(value.sessionLifetimeMinutes)
        : seededMinutes,
    passwordMinLength:
      Number.isInteger(value.passwordMinLength) &&
      Number(value.passwordMinLength) >= 12 &&
      Number(value.passwordMinLength) <= 128
        ? Number(value.passwordMinLength)
        : DEFAULT_SECURITY_SETTINGS.passwordMinLength,
    requireUppercase: value.requireUppercase === true,
    requireLowercase: value.requireLowercase === true,
    requireNumber: value.requireNumber === true,
    requireSymbol: value.requireSymbol === true,
  };
}

export async function setSecuritySettings(value: SecuritySettings) {
  await store.mutate((stored) => {
    stored.security = value;
  });
  return getSecuritySettings();
}

export function passwordPolicyError(
  password: string,
  policy: SecuritySettings,
) {
  if (password.length < policy.passwordMinLength || password.length > 128)
    return `Use a password of at least ${policy.passwordMinLength} characters.`;
  if (/[\x00-\x1f\x7f]/.test(password))
    return "Control characters are not allowed.";
  if (policy.requireUppercase && !/[A-Z]/.test(password))
    return "Add an uppercase letter.";
  if (policy.requireLowercase && !/[a-z]/.test(password))
    return "Add a lowercase letter.";
  if (policy.requireNumber && !/[0-9]/.test(password)) return "Add a number.";
  if (policy.requireSymbol && !/[^A-Za-z0-9]/.test(password))
    return "Add a symbol.";
  return null;
}
