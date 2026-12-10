import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getServerPublicIp } from "@/server/network/server-ip";
import { isPublicFleetAddress } from "@/server/fleet/network";
import {
  loadRegistrationState,
  newRegistrationState,
  publicRegistrationState,
  saveRegistrationState,
  serializeRegistration,
  type PublicRegistrationState,
} from "./store";

export const REGISTRY_ORIGIN = "https://panelavo.cloud";
const REPORT_INTERVAL_MS = 24 * 60 * 60_000;
type RegistryFetch = typeof fetch;

async function currentVersion() {
  const value = JSON.parse(
    await readFile(join(process.cwd(), "package.json"), "utf8"),
  ) as { version?: unknown };
  if (typeof value.version !== "string") throw new Error("Panelavo version is unavailable.");
  return value.version;
}

async function currentServerIp() {
  const value = await getServerPublicIp();
  if (!isPublicFleetAddress(value))
    throw new Error("The server's public IP address is unavailable.");
  return value;
}

async function request(path: string, init: RequestInit, fetcher: RegistryFetch) {
  const response = await fetcher(`${REGISTRY_ORIGIN}${path}`, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
    headers: { "content-type": "application/json", ...init.headers },
  });
  await response.body?.cancel().catch(() => undefined);
  return response;
}

function safeError(error: unknown) {
  return error instanceof Error
    ? error.message.slice(0, 200)
    : "Panelavo Cloud could not be reached.";
}

export async function getRegistration(): Promise<PublicRegistrationState> {
  return publicRegistrationState(await loadRegistrationState());
}

export async function enableRegistration(
  input: { code: string; label?: string },
  fetcher: RegistryFetch = fetch,
) {
  return serializeRegistration(async () => {
    const existing = await loadRegistrationState();
    if (existing.pendingCleanup)
      throw new Error("Retry the pending Panelavo Cloud cleanup before registering again.");
    const state = existing.enabled && existing.installationId && existing.token
      ? { ...existing, label: undefined, pendingCode: input.code, error: undefined }
      : newRegistrationState(input.code, existing.installationId);
    // Persist the locally generated, private reporting identity before the first
    // request so a network timeout can be retried without creating a duplicate.
    await saveRegistrationState(state);
    await attemptRegistration(state, fetcher);
    return publicRegistrationState(state);
  });
}

async function attemptRegistration(
  state: Awaited<ReturnType<typeof loadRegistrationState>>,
  fetcher: RegistryFetch,
) {
  if (!state.enabled || !state.installationId || !state.token || !state.pendingCode) return;
  state.lastAttemptAt = new Date().toISOString();
  try {
    const [version, serverIp] = await Promise.all([
      currentVersion(),
      currentServerIp(),
    ]);
    const response = await request(
      "/api/v1/installations/register",
      {
        method: "POST",
        body: JSON.stringify({
          code: state.pendingCode,
          installationId: state.installationId,
          token: state.token,
          version,
          serverIp,
        }),
      },
      fetcher,
    );
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) state.pendingCode = undefined;
      state.error = response.status >= 400 && response.status < 500
        ? "That registration code was rejected. Generate a new code in Panelavo Cloud."
        : `Panelavo Cloud returned HTTP ${response.status}.`;
    } else {
      state.pendingCode = undefined;
      state.error = undefined;
      state.lastSuccessfulReportAt = new Date().toISOString();
      state.lastSuccessfulVersion = version;
      state.lastSuccessfulServerIp = serverIp;
    }
  } catch (error) {
    // Keep the one-use code only when delivery is uncertain so the exact same
    // installation identity can safely retry an idempotent registration.
    state.error = safeError(error);
  }
  await saveRegistrationState(state);
}

export async function reportRegistration(fetcher: RegistryFetch = fetch) {
  return serializeRegistration(async () => {
    const state = await loadRegistrationState();
    if (!state.enabled) return publicRegistrationState(state);
    if (state.pendingCode) {
      await attemptRegistration(state, fetcher);
      return publicRegistrationState(state);
    }
    if (!state.installationId || !state.token || !state.lastSuccessfulReportAt)
      return publicRegistrationState(state);
    const [version, serverIp] = await Promise.all([
      currentVersion(),
      currentServerIp(),
    ]);
    if (
      state.lastSuccessfulVersion === version &&
      state.lastSuccessfulServerIp === serverIp &&
      Date.now() - new Date(state.lastSuccessfulReportAt).getTime() < REPORT_INTERVAL_MS
    ) return publicRegistrationState(state);
    state.lastAttemptAt = new Date().toISOString();
    try {
      const response = await request(
        `/api/v1/installations/${state.installationId}/reports`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${state.token}` },
          body: JSON.stringify({ version, serverIp }),
        },
        fetcher,
      );
      if (!response.ok) throw new Error(`Panelavo Cloud returned HTTP ${response.status}.`);
      state.lastSuccessfulReportAt = new Date().toISOString();
      state.lastSuccessfulVersion = version;
      state.lastSuccessfulServerIp = serverIp;
      state.error = undefined;
    } catch (error) {
      state.error = safeError(error);
    }
    await saveRegistrationState(state);
    return publicRegistrationState(state);
  });
}

export async function disconnectRegistration(
  erase: boolean,
  fetcher: RegistryFetch = fetch,
) {
  return serializeRegistration(async () => {
    const state = await loadRegistrationState();
    if ((state.enabled || state.pendingCleanup) && state.installationId && state.token) {
      const cleanup: "erase" | "disconnect" =
        erase || state.pendingCleanup === "erase" ? "erase" : "disconnect";
      try {
        const response = await request(
          `/api/v1/installations/${state.installationId}${cleanup === "erase" ? "" : "/disconnect"}`,
          {
            method: cleanup === "erase" ? "DELETE" : "POST",
            headers: { authorization: `Bearer ${state.token}` },
            ...(cleanup === "erase" ? {} : { body: "{}" }),
          },
          fetcher,
        );
        if (!response.ok) throw new Error(`Panelavo Cloud returned HTTP ${response.status}.`);
      } catch (error) {
        const pending = {
          ...state,
          enabled: false,
          pendingCode: undefined,
          pendingCleanup: cleanup,
          error: `${safeError(error)} Local reporting is disabled; retry cloud cleanup when available.`,
        };
        await saveRegistrationState(pending);
        return publicRegistrationState(pending);
      }
    }
    const disabled = {
      enabled: false,
      ...(state.installationId ? { installationId: state.installationId } : {}),
    };
    await saveRegistrationState(disabled);
    return publicRegistrationState(disabled);
  });
}
