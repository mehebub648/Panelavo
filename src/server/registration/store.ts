import { randomBytes, randomUUID } from "node:crypto";
import { jsonStore } from "@/server/storage/json-store";

type RegistrationState = {
  enabled: boolean;
  installationId?: string;
  token?: string;
  // Kept only so an older local state file remains readable. New reports never
  // send or expose this former free-form label.
  label?: string;
  pendingCode?: string;
  lastAttemptAt?: string;
  lastSuccessfulReportAt?: string;
  lastSuccessfulVersion?: string;
  lastSuccessfulServerIp?: string;
  error?: string;
  pendingCleanup?: "disconnect" | "erase";
};

export type PublicRegistrationState = {
  enabled: boolean;
  status: "off" | "registering" | "connected" | "needs-code" | "cleanup-pending";
  installationId?: string;
  lastAttemptAt?: string;
  lastSuccessfulReportAt?: string;
  error?: string;
  pendingCleanup?: "disconnect" | "erase";
};

const fallback = (): RegistrationState => ({ enabled: false });
const store = jsonStore<RegistrationState>(
  "installation-registration.json",
  fallback,
  (value) => {
    if (!value || typeof value !== "object") return fallback();
    const input = value as Partial<RegistrationState>;
    const installationId = typeof input.installationId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.installationId)
      ? input.installationId
      : undefined;
    const token = typeof input.token === "string" && /^[0-9a-f]{64}$/.test(input.token)
      ? input.token
      : undefined;
    const pendingCleanup = input.pendingCleanup === "disconnect" || input.pendingCleanup === "erase"
      ? input.pendingCleanup
      : undefined;
    const credentialsValid = Boolean(installationId && token);
    return {
      enabled: input.enabled === true && credentialsValid && !pendingCleanup,
      ...(installationId ? { installationId } : {}),
      ...(token ? { token } : {}),
      ...(typeof input.label === "string" ? { label: input.label } : {}),
      ...(typeof input.pendingCode === "string" ? { pendingCode: input.pendingCode } : {}),
      ...(typeof input.lastAttemptAt === "string" ? { lastAttemptAt: input.lastAttemptAt } : {}),
      ...(typeof input.lastSuccessfulReportAt === "string" ? { lastSuccessfulReportAt: input.lastSuccessfulReportAt } : {}),
      ...(typeof input.lastSuccessfulVersion === "string" ? { lastSuccessfulVersion: input.lastSuccessfulVersion } : {}),
      ...(typeof input.lastSuccessfulServerIp === "string" ? { lastSuccessfulServerIp: input.lastSuccessfulServerIp } : {}),
      ...(typeof input.error === "string" ? { error: input.error } : {}),
      ...(pendingCleanup && credentialsValid ? { pendingCleanup } : {}),
    };
  },
  true,
);

let queue: Promise<unknown> = Promise.resolve();

export function serializeRegistration<T>(operation: () => Promise<T>): Promise<T> {
  const current = queue.then(operation);
  queue = current.catch(() => undefined);
  return current;
}

export function loadRegistrationState() {
  return store.load();
}

export function saveRegistrationState(state: RegistrationState) {
  return store.save(state);
}

export function newRegistrationState(
  code: string,
  installationId: string = randomUUID(),
): RegistrationState {
  return {
    enabled: true,
    installationId,
    token: randomBytes(32).toString("hex"),
    pendingCode: code,
  };
}

export function getOrCreateInstallationId() {
  return serializeRegistration(async () => {
    const state = await loadRegistrationState();
    if (state.installationId) return state.installationId;
    const installationId = randomUUID();
    await saveRegistrationState({ ...state, installationId });
    return installationId;
  });
}

export function publicRegistrationState(state: RegistrationState): PublicRegistrationState {
  const credentialsReady = Boolean(state.installationId && state.token);
  return {
    enabled: state.enabled,
    status: state.pendingCleanup
      ? "cleanup-pending"
      : !state.enabled
      ? "off"
      : state.pendingCode
        ? "registering"
        : credentialsReady && state.lastSuccessfulReportAt
          ? "connected"
          : "needs-code",
    ...(state.installationId ? { installationId: state.installationId } : {}),
    ...(state.lastAttemptAt ? { lastAttemptAt: state.lastAttemptAt } : {}),
    ...(state.lastSuccessfulReportAt ? { lastSuccessfulReportAt: state.lastSuccessfulReportAt } : {}),
    ...(state.error ? { error: state.error } : {}),
    ...(state.pendingCleanup ? { pendingCleanup: state.pendingCleanup } : {}),
  };
}

export function resetRegistrationQueueForTests() {
  queue = Promise.resolve();
}
