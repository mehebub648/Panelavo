import { cache } from "react";
import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import type {
  CloudPanelClient,
  CloudPanelLoginResult,
  CloudPanelSession,
  CloudPanelSite,
  CloudPanelUser,
  CreateSiteInput,
  ServerInfo,
  ServerMaintenanceState,
  ServerResources,
  ServerStorageBreakdown,
  ServerStorageCleanupResult,
  SiteCreationOptions,
  SiteDatastoreOperation,
  SiteEndpointOperation,
  SiteEndpointResult,
  SiteReleaseOperation,
  SiteRecoveryOperation,
  SiteSectionExecutionOptions,
  UpdateProfileInput,
} from "@/types/cloudpanel";
import type {
  IncomingRootMove,
  OutgoingRootMove,
  SiteMoveBackgroundOperation,
  SiteMoveOperation,
} from "@/types/site-moves";
import type { VpnManageInput, VpnManageResult, VpnState } from "@/types/vpn";
import { isPanelAdmin } from "@/server/auth/panel-roles";
import { getDatabaseManagerUrl } from "@/server/sites/database-manager";
import {
  getSiteRootOverride,
  getSiteRootOverrides,
} from "@/server/sites/site-root-overlay";
import { getSiteTypeOverrides } from "@/server/sites/site-type-overlay";
import { AppError } from "./errors";
import {
  BROKER_SOCKET_MAX_TIMEOUT_MS,
  brokerSocketPath,
  callBrokerSocket,
} from "./broker-socket";
import { clearScopedReads, scopedRead } from "@/server/request-scope";
import packageJson from "../../../package.json";

// Declared once in package.json. The root-owned bridge keeps its own literal
// (it must not read the panel's writable tree); CI checks both agree.
export const CLOUDPANEL_BROKER_PROTOCOL_VERSION: number =
  packageJson.panelavo.brokerProtocolVersion;
export const CLOUDPANEL_BROKER_PATH =
  "/usr/local/libexec/panelavo/panelavo-broker";

const SITE_SECTION_TIMEOUTS: Readonly<Record<string, number>> = {
  actions: 1_850_000,
  backups: 1_850_000,
  "file-manager": 620_000,
  git: 300_000,
  terminal: 200_000,
  env: 60_000,
};

export function siteSectionTimeout(section: string) {
  return SITE_SECTION_TIMEOUTS[section];
}

export type BridgeResult = {
  ok: boolean;
  code?: string | null;
  message?: string | null;
  user?: CloudPanelUser & { mfa?: boolean };
  site?: CloudPanelSite;
  sites?: CloudPanelSite[];
  data?: unknown;
};

export type DurableOperationStatus = {
  operationId: string;
  siteId: string;
  status: "missing" | "running" | "completed" | "unknown";
  result?: BridgeResult;
};

export function createdSiteFromBridge(
  result: Pick<BridgeResult, "site">,
  expectedDomain: string,
) {
  const site = result.site;
  if (
    !site ||
    !site.id.trim() ||
    site.domain.toLowerCase() !== expectedDomain.toLowerCase()
  ) {
    throw new AppError(
      "SITE_CREATION_FAILED",
      "The server did not return the created website identity.",
      502,
    );
  }
  return site;
}

// Next.js loads server modules twice (instrumentation and routes); keep these
// caches on globalThis so both copies share one broker health check and one
// server inventory instead of each collecting its own.
type LiveClientCaches = {
  brokerHealth?: { checkedAt: number; promise: Promise<void> };
  serverInfo?: { value: ServerInfo; expiresAt: number };
  pendingServerInfo?: Promise<ServerInfo>;
};
const caches = ((
  globalThis as typeof globalThis & { __panelLiveClientCaches?: LiveClientCaches }
).__panelLiveClientCaches ??= {});

function parseBrokerOutput(output: string): BridgeResult {
  try {
    const jsonStart = output.indexOf("{");
    const jsonEnd = output.lastIndexOf("}");
    if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd >= jsonStart) {
      return JSON.parse(output.slice(jsonStart, jsonEnd + 1)) as BridgeResult;
    }
    return JSON.parse(output.trim()) as BridgeResult;
  } catch {
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The privileged server service returned invalid data.",
      503,
    );
  }
}

const BROKER_STDOUT_LIMIT = 5_000_000;
const BROKER_PIPE_GRACE_MS = 5_000;

/** Turns a finished broker call into its result or the matching error. */
function brokerReply(
  code: number | null,
  signal: NodeJS.Signals | null,
  stdout: string,
  overflow: boolean,
): BridgeResult {
  if (code === 0 && overflow)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The privileged server response exceeded the 5 MB limit.",
      502,
    );
  if (code === 0) return parseBrokerOutput(stdout);
  // The bridge exits 1 with a structured refusal for some failures (a proxy
  // it could not restore, VPN conflicts). Keep that reply instead of
  // replacing it with a generic message.
  if (signal !== "SIGKILL" && !overflow) {
    try {
      const reply = parseBrokerOutput(stdout);
      if (reply && reply.ok === false && typeof reply.code === "string")
        return reply;
    } catch {
      // Not a structured reply; fall through to the generic error.
    }
  }
  throw new AppError(
    signal === "SIGKILL" ? "REQUEST_TIMEOUT" : "CLOUDPANEL_UNAVAILABLE",
    signal === "SIGKILL"
      ? "The privileged server service took too long to respond."
      : "The privileged server service rejected the request.",
    signal === "SIGKILL" ? 504 : 503,
  );
}

/** Any change of a website that is being moved is refused with the reason. */
function refuseMoving(result: BridgeResult) {
  if (!result.ok && result.code === "SITE_MOVING")
    throw siteMoveBridgeError(result);
  return result;
}

function refusedForProtocol(output: string): boolean {
  try {
    return parseBrokerOutput(output).code === "BROKER_PROTOCOL_MISMATCH";
  } catch {
    return false;
  }
}

/**
 * Sends a request to the long-lived root broker when it is running, and to a
 * one-shot `sudo` broker otherwise. Calls with progress events, cancellation
 * or a limit above two minutes always use the one-shot broker, which can be
 * killed. The one-shot broker also answers when nothing reached the socket, or
 * when an older long-lived broker refused the protocol before running anything.
 */
function invokeBroker(
  input: Record<string, unknown>,
  timeout = 15_000,
  execution: SiteSectionExecutionOptions = {},
): Promise<BridgeResult> {
  const payload = JSON.stringify({
    protocolVersion: CLOUDPANEL_BROKER_PROTOCOL_VERSION,
    ...input,
  });
  const socket =
    execution.signal ||
    execution.onProgress ||
    timeout > BROKER_SOCKET_MAX_TIMEOUT_MS
      ? null
      : brokerSocketPath();
  if (!socket) return invokeBrokerProcess(payload, timeout, execution);
  return callBrokerSocket(socket, payload, timeout, BROKER_STDOUT_LIMIT).then(
    (reply) => {
      if (reply.kind === "unavailable")
        return invokeBrokerProcess(payload, timeout, execution);
      if (reply.kind === "timeout")
        throw new AppError(
          "REQUEST_TIMEOUT",
          "The privileged server service took too long to respond.",
          504,
        );
      if (reply.code !== 0 && refusedForProtocol(reply.output))
        return invokeBrokerProcess(payload, timeout, execution);
      return brokerReply(reply.code, null, reply.output, reply.overflow);
    },
  );
}

function invokeBrokerProcess(
  payload: string,
  timeout: number,
  execution: SiteSectionExecutionOptions,
): Promise<BridgeResult> {
  return new Promise((resolve, reject) => {
    if (execution.signal?.aborted) {
      reject(
        new AppError("REQUEST_CANCELLED", "The operation was cancelled.", 409),
      );
      return;
    }
    const child = spawn("/usr/bin/sudo", ["-n", CLOUDPANEL_BROKER_PATH], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stoppedBy: "timeout" | "cancel" | undefined;
    const stop = (reason: "timeout" | "cancel") => {
      if (stoppedBy || child.exitCode !== null || child.signalCode !== null)
        return;
      stoppedBy = reason;
      try {
        if (process.platform !== "win32" && child.pid)
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const abort = () => stop("cancel");
    execution.signal?.addEventListener("abort", abort, { once: true });
    let stdout = "";
    let stdoutOverflow = false;
    let stderr = "";
    let eventBuffer = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let progressQueue: Promise<unknown> = Promise.resolve();
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < BROKER_STDOUT_LIMIT)
        stdout += stdoutDecoder.write(chunk);
      else stdoutOverflow = true;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (stderr.length < 500_000) stderr += text;
      if (!execution.onProgress) return;
      eventBuffer += text;
      const lines = eventBuffer.split("\n");
      eventBuffer = (lines.pop() ?? "").slice(-32_000);
      for (const line of lines) {
        if (!line.startsWith("PANELAVO_EVENT ") || line.length > 32_000)
          continue;
        try {
          const event = JSON.parse(line.slice(15));
          if (
            !["source", "step"].includes(event.type) ||
            !["running", "succeeded", "failed"].includes(event.status) ||
            typeof event.label !== "string"
          )
            continue;
          progressQueue = progressQueue
            .then(() => execution.onProgress?.(event))
            .catch(() => undefined);
        } catch {
          /* Non-event stderr remains available to error handling. */
        }
      }
    });
    child.stdin.end(payload);
    const timer = setTimeout(() => stop("timeout"), timeout);
    let pipeTimer: NodeJS.Timeout | undefined;
    // "close" waits for every stdio pipe. A descendant that escaped the
    // killed process group could hold them open forever, so release the pipes
    // shortly after the broker itself has exited.
    child.on("exit", () => {
      pipeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, BROKER_PIPE_GRACE_MS);
      pipeTimer.unref?.();
    });
    child.on("error", () => {
      clearTimeout(timer);
      clearTimeout(pipeTimer);
      execution.signal?.removeEventListener("abort", abort);
      reject(
        new AppError(
          "CLOUDPANEL_UNAVAILABLE",
          "The privileged server service could not be started.",
          503,
        ),
      );
    });
    child.on("close", async (code, signal) => {
      await progressQueue;
      clearTimeout(timer);
      clearTimeout(pipeTimer);
      execution.signal?.removeEventListener("abort", abort);
      if (stoppedBy === "cancel") {
        reject(
          new AppError(
            "REQUEST_CANCELLED",
            "The operation was cancelled.",
            409,
          ),
        );
        return;
      }
      if (stoppedBy === "timeout") {
        reject(
          new AppError(
            "REQUEST_TIMEOUT",
            "The privileged server service took too long to respond.",
            504,
          ),
        );
        return;
      }
      try {
        resolve(brokerReply(code, signal, stdout, stdoutOverflow));
      } catch (error) {
        reject(error);
      }
    });
  });
}

export async function getDurableOperationStatus(input: {
  username: string;
  domain: string;
  operationId: string;
  expectedSiteId?: string;
}): Promise<DurableOperationStatus> {
  const result = await invokeBroker({ action: "operation-status", ...input });
  if (!result.ok)
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The privileged server service could not confirm the operation status.",
      503,
    );
  const data = result.data as Partial<DurableOperationStatus> | undefined;
  if (
    !data ||
    data.operationId !== input.operationId ||
    typeof data.siteId !== "string" ||
    !["missing", "running", "completed", "unknown"].includes(
      String(data.status),
    ) ||
    (input.expectedSiteId !== undefined &&
      data.siteId !== input.expectedSiteId) ||
    (data.status === "completed" &&
      (!data.result || typeof data.result.ok !== "boolean"))
  )
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The privileged server service returned an invalid operation status.",
      503,
    );
  return data as DurableOperationStatus;
}

export async function runScheduledBackup(input: {
  domain: string;
  applicationRootDirectory?: string;
  retention: number;
  slot: string;
}): Promise<{ skipped: boolean; backupId?: string; reused?: boolean }> {
  await checkCloudPanelBroker();
  const result = await invokeBroker(
    { action: "scheduled-backup", ...input },
    1_850_000,
  );
  if (result.code === "OPERATION_BUSY" || result.code === "SITE_MOVING")
    return { skipped: true };
  if (!result.ok) throw siteSectionBridgeError(result);
  return {
    skipped: false,
    backupId: (result.data as { backupId?: string } | undefined)?.backupId,
    reused: (result.data as { reused?: boolean } | undefined)?.reused,
  };
}

export async function prepareBackupStaging(): Promise<{ directory: string }> {
  await checkCloudPanelBroker();
  const result = await invokeBroker({ action: "backup-staging" });
  if (!result.ok) throw siteSectionBridgeError(result);
  const data = result.data as { directory?: string } | undefined;
  if (!data?.directory?.match(/^\/run\/user\/\d+\/panelavo-backup-staging$/))
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The backup staging path was invalid.",
      503,
    );
  return { directory: data.directory };
}

export async function stageBackupBundle(input: {
  domain: string;
  id: string;
  applicationRootDirectory?: string;
}): Promise<{ path: string; bytes: number }> {
  await checkCloudPanelBroker();
  const result = await invokeBroker(
    { action: "stage-backup", ...input },
    920_000,
  );
  if (!result.ok) throw siteSectionBridgeError(result);
  const data = result.data as { path?: string; bytes?: number } | undefined;
  if (
    !data?.path?.match(
      /^\/run\/user\/\d+\/panelavo-backup-staging\/[a-f0-9]{32}\.tar\.gz$/,
    )
  )
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The staged backup path was invalid.",
      503,
    );
  return { path: data.path, bytes: Number(data.bytes ?? 0) };
}

export async function importBackupBundle(input: {
  domain: string;
  id: string;
  path: string;
  applicationRootDirectory?: string;
}) {
  await checkCloudPanelBroker();
  const result = await invokeBroker(
    { action: "import-backup-bundle", ...input },
    920_000,
  );
  if (!result.ok) throw siteSectionBridgeError(result);
}

/** Steps of a move that no signed-in user is needed for; see moves/scheduler.ts. */
async function siteMoveBackground(operation: SiteMoveBackgroundOperation) {
  await checkCloudPanelBroker();
  const result = await invokeBroker(
    { action: "site-move-background", ...operation },
    60_000,
  );
  if (!result.ok || !result.data) throw siteMoveBridgeError(result);
  return result.data;
}

export async function listRootMoves() {
  return (await siteMoveBackground({ operation: "list" })) as {
    incoming: IncomingRootMove[];
    outgoing: OutgoingRootMove[];
  };
}

/** The old panel's records of a website that has moved here. Not checked yet. */
export async function readMovedPanelRecords(id: string) {
  const data = (await siteMoveBackground({ operation: "panel", id })) as {
    panel?: unknown;
  };
  return data.panel;
}

export async function updateRootMove(
  operation: Exclude<
    SiteMoveBackgroundOperation,
    { operation: "list" | "panel" }
  >,
) {
  await siteMoveBackground(operation);
}

export function siteMoveBridgeError(result: BridgeResult) {
  const message =
    result.message?.trim() || "The server could not carry out this step.";
  switch (result.code) {
    case "FORBIDDEN":
      return new AppError(
        "FORBIDDEN",
        result.message?.trim() ||
          "Only a Super Admin can move websites between servers.",
        403,
      );
    case "OPERATION_BUSY":
      return new AppError("OPERATION_BUSY", message, 409);
    case "SITE_NOT_FOUND":
      return new AppError("SITE_NOT_FOUND", message, 404);
    case "SITE_MOVING":
      return new AppError("SITE_MOVING", message, 409);
    case "MOVE_UNREACHABLE":
    case "MOVE_REFUSED":
      return new AppError("REMOTE_ERROR", message, 502);
    case "INVALID_REQUEST":
      return new AppError("INVALID_REQUEST", message, 400);
    default:
      return new AppError(
        result.code ? "INVALID_REQUEST" : "CLOUDPANEL_UNAVAILABLE",
        message,
        result.code ? 409 : 503,
      );
  }
}

export async function runDatabaseGatewayReconcile() {
  await checkCloudPanelBroker();
  const result = await invokeBroker(
    { action: "database-gateway-reconcile" },
    120_000,
  );
  if (!result.ok) throw siteSectionBridgeError(result);
  return result.data as {
    ready: boolean;
    checkedAt: string;
    repaired: number;
    degraded: number;
    /** Public endpoints in the gateway state (absent from older bridges). */
    endpoints?: number;
  };
}

export async function getDatabaseGatewayCa() {
  await checkCloudPanelBroker();
  const result = await invokeBroker({ action: "database-gateway-ca" });
  if (!result.ok || !result.data)
    throw new AppError(
      "SITE_NOT_FOUND",
      "The database gateway CA certificate is unavailable.",
      404,
    );
  return result.data as {
    certificate: string;
    tlsTrust: "public" | "panelavo-ca";
    suffix: string;
  };
}

export async function runStorageHygiene() {
  await checkCloudPanelBroker();
  const result = await invokeBroker({ action: "storage-hygiene" }, 1_250_000);
  if (!result.ok || !result.data) throw siteSectionBridgeError(result);
  return result.data as {
    checkedAt: string;
    lastCleanupAt?: string;
    mode?: "normal" | "emergency";
    beforePercent?: number;
    afterPercent?: number;
    reclaimedBytes?: number;
    availableBytes: number;
    requiredAvailableBytes: number;
    blocked: boolean;
    reason?: string;
  };
}

export async function getHostMaintenanceStatus() {
  await checkCloudPanelBroker();
  const result = await invokeBroker({ action: "host-maintenance" }, 60_000);
  if (!result.ok || !result.data) throw siteSectionBridgeError(result);
  return result.data as ServerMaintenanceState;
}

export async function checkCloudPanelBroker() {
  const now = Date.now();
  if (!caches.brokerHealth || now - caches.brokerHealth.checkedAt > 60_000) {
    const promise = invokeBroker({ action: "broker-health" }).then((result) => {
      const data = result.data as
        | {
            protocolVersion?: number;
            privileged?: boolean;
            cloudPanelAvailable?: boolean;
            directClpctlDenied?: boolean;
            databaseGatewayReady?: boolean;
          }
        | undefined;
      if (
        !result.ok ||
        data?.protocolVersion !== CLOUDPANEL_BROKER_PROTOCOL_VERSION ||
        data.privileged !== true ||
        data.cloudPanelAvailable !== true ||
        data.directClpctlDenied !== true
      ) {
        throw new AppError(
          "CLOUDPANEL_UNAVAILABLE",
          "The installed server service is unavailable or incompatible.",
          503,
        );
      }
    });
    caches.brokerHealth = { checkedAt: now, promise };
  }
  try {
    await caches.brokerHealth.promise;
  } catch (error) {
    caches.brokerHealth = undefined;
    throw error;
  }
}

function siteRootBridgeError(result: BridgeResult) {
  if (result.code !== "SITE_PATH_INVALID") return;
  const data = result.data as Record<string, unknown> | undefined;
  const validPath = (value: unknown): value is string =>
    typeof value === "string" &&
    value.startsWith("/") &&
    value.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(value);
  if (
    !data ||
    (data.kind !== "application" && data.kind !== "serving") ||
    !validPath(data.requested) ||
    !validPath(data.boundary) ||
    (data.resolved !== null && !validPath(data.resolved))
  )
    return new AppError(
      "INVALID_REQUEST",
      "The website root could not be validated inside its htdocs boundary.",
      400,
    );
  const root =
    data.kind === "application" ? "Application root" : "Serving root";
  const resolution =
    data.resolved === null
      ? "could not be resolved"
      : `resolves to ${JSON.stringify(data.resolved)}`;
  return new AppError(
    "INVALID_REQUEST",
    `${root} ${JSON.stringify(data.requested)} ${resolution}. Both roots must resolve inside the website boundary ${JSON.stringify(data.boundary)}. Choose a directory inside that htdocs folder.`,
    400,
  );
}

export function siteSectionBridgeError(result: BridgeResult) {
  const rootError = siteRootBridgeError(result);
  if (rootError) return rootError;
  if (result.code === "UPLOAD_TOO_LARGE")
    return new AppError(
      "INVALID_REQUEST",
      "The upload is too large. Files must be 64 MiB or smaller.",
      413,
    );
  if (result.code === "DIRECTORY_NOT_EMPTY")
    return new AppError(
      "INVALID_REQUEST",
      result.message ||
        "The application folder contains existing files. Review the listed files and preserve them before cloning, or choose an empty application folder in Settings.",
      409,
    );
  if (result.code === "GIT_CONFLICT")
    return new AppError(
      "INVALID_REQUEST",
      result.message || "Resolve the repository conflict before deploying.",
      409,
    );
  if (result.code === "GIT_FAILED") {
    const detail = result.message ?? "";
    const remedies: ReadonlyArray<readonly [RegExp, string]> = [
      [
        /publickey|authentication failed|could not read username|permission denied.*(?:git@|publickey)/i,
        "Repository authentication failed. Add this website's public deployment key in Connection, or check the HTTPS repository credentials.",
      ],
      [
        /CONFLICT|unmerged files|resolve your current index|you have not concluded your merge|merging is not possible/i,
        "Git needs conflict recovery. Open Recovery, resolve each listed file, then continue or abort the operation.",
      ],
      [
        /would be overwritten|local changes|unstaged changes|untracked working tree files|index contains uncommitted/i,
        "Git stopped to protect your local files. Open Changes, review and commit them, then retry the branch switch or update.",
      ],
      [
        /not possible to fast-forward|non-fast-forward|fetch first|divergent branches|histories.*diverged/i,
        "The local and remote branches have different commits. Fetch the latest branches, review History, then merge the appropriate branch in Branches before pushing.",
      ],
      [
        /no tracking information|no upstream branch|upstream.*(?:not set|does not exist)|no such ref was fetched/i,
        "This branch has no usable upstream. Fetch the repository, then select a fetched remote branch in Branches to set its upstream.",
      ],
      [
        /unable to auto-detect email|author identity unknown|empty ident name/i,
        "Git has no commit identity. Set this website user's name and email through its Terminal, then retry the commit.",
      ],
      [
        /does not have any commits|ambiguous argument ['"]?HEAD|bad revision ['"]?HEAD|not a valid object name.*HEAD/i,
        "This repository has no first commit. Open Changes and create the initial commit before creating or merging branches.",
      ],
      [
        /host key verification failed|remote host identification has changed/i,
        "The Git server's SSH identity could not be verified. Check its published fingerprint and this website user's known_hosts file before reconnecting.",
      ],
      [
        /could not resolve host|could not resolve hostname|connection timed out|failed to connect/i,
        "The website could not reach the Git server. Check the repository host and server network connection, then retry in Connection.",
      ],
      [
        /repository not found|not found|does not exist|invalid reference|unknown revision|pathspec.*did not match/i,
        "The repository or branch was not found. Check repository access in Connection, then fetch and choose an available branch in Branches.",
      ],
      [
        /nothing to commit/i,
        "There are no new changes to commit. Refresh Changes to see the current working tree.",
      ],
      [
        /permission denied/i,
        "Git could not write this website's files. Check application-folder access for the website user in Operations.",
      ],
    ];
    const message =
      remedies.find(([pattern]) => pattern.test(detail))?.[1] ||
      "Git could not finish the operation. Refresh the repository, then review Connection and Recovery for the next step.";
    return new AppError("SITE_UPDATE_FAILED", message, 422);
  }
  if (result.code === "OPERATION_BUSY")
    return new AppError(
      "SITE_UPDATE_FAILED",
      "Another operation is already running for this website. Wait for it to finish, then run the preflight again.",
      409,
    );
  if (result.code === "TOOL_UNAVAILABLE")
    return new AppError(
      "SITE_UPDATE_FAILED",
      "A required runtime tool is unavailable. Review the failed preflight check before trying again.",
      409,
    );
  if (result.code === "UNSAFE_COMPOSE")
    return new AppError(
      "INVALID_REQUEST",
      "The Compose configuration does not satisfy Panelavo's host safety policy. Review the preflight blocker and update the project configuration.",
      422,
    );
  if (result.code === "ACTION_UNAVAILABLE")
    return new AppError(
      "INVALID_REQUEST",
      "That action is no longer available for the detected website architecture. Run the preflight again.",
      409,
    );
  if (result.code === "FORBIDDEN")
    return new AppError(
      "FORBIDDEN",
      "This operation requires a Super Admin.",
      403,
    );
  if (result.code === "INVALID_REQUEST" || result.code === "INVALID_ACTION")
    return new AppError(
      "INVALID_REQUEST",
      // Bridge refusals often say exactly what to change ("Choose a valid
      // branch name."); keep that text when it is there.
      result.message?.trim().slice(0, 500) || "The website operation is not valid.",
      400,
    );
  // The bridge often computes a precise, operator-facing reason (e.g. a failed
  // tar/db export, a missing app root) and returns it as SITE_UPDATE_FAILED.
  // Surface that detail instead of collapsing every failure to a generic 502.
  const detail = result.message?.trim();
  return new AppError(
    "SITE_UPDATE_FAILED",
    detail || "The server could not apply the change.",
    502,
  );
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;

// Let's Encrypt failures from clpctl name the address that failed. Only a
// validated hostname from that output reaches the user, never the raw text.
export function certificateIssueErrorMessage(detail: string) {
  const failed = /^\s*([^\s:]+): Domain could not be validated/im.exec(detail)?.[1];
  if (failed && HOSTNAME.test(failed))
    return `Let's Encrypt could not validate ${failed.toLowerCase()}: it could not fetch the challenge file there. Make sure that name points to this server and is one of this website's domains, or remove its DNS record, then try again. The current certificate was not changed.`;
  if (/rateLimited|too many (certificates|failed authorizations)/i.test(detail))
    return "Let's Encrypt's rate limit was reached for this domain. Wait before trying again. The current certificate was not changed.";
  return privilegedErrorMessage(detail, "The server could not install the certificate.");
}

export function privilegedErrorMessage(detail: string, fallback: string) {
  if (/already exists|duplicate|already in use/i.test(detail))
    return "That name is already in use.";
  if (/database(Name|UserName)|database[-_\s]?(name|username)/i.test(detail)) {
    return "Use 2–50 characters, starting with a letter and containing only letters, numbers, and hyphens.";
  }
  return fallback;
}

const SAFE_SITE_UPDATE_DETAILS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "INVALID_REQUEST",
    /^Application port \d{1,5} is already reserved or listening on this server\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^Port \d{1,5} is reserved by another CloudPanel website\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^Port \d{1,5} also has a public, wildcard, or foreign listener and cannot be used safely\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^Port \d{1,5} is listening, but it is not a loopback listener owned by this project\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^The port belongs to this project, but curl is unavailable for the health check\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^The project owns this loopback port, but its HTTP health check failed\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^Panelavo could not inspect listeners because the ss tool is unavailable\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^Panelavo could not inspect the server listener table\. Refresh after checking the ss tool and broker permissions\.$/,
  ],
  [
    "INVALID_REQUEST",
    /^The selected upstream stopped responding while CloudPanel was updated\. The previous proxy setting was restored\.$/,
  ],
  [
    "BRIDGE_FAILED",
    /^The selected upstream stopped responding, and Panelavo could not restore the previous proxy setting automatically\.$/,
  ],
];

export function siteUpdateErrorMessage(
  result: Pick<BridgeResult, "code" | "message">,
  fallback: string,
) {
  const detail = result.message?.trim() ?? "";
  return SAFE_SITE_UPDATE_DETAILS.some(
    ([code, pattern]) => code === result.code && pattern.test(detail),
  )
    ? detail
    : fallback;
}

export function vpnBridgeError(result: BridgeResult) {
  const detail = result.message?.trim();
  if (result.code === "FORBIDDEN")
    return new AppError(
      "FORBIDDEN",
      "VPN management is available to super administrators only.",
      403,
    );
  if (result.code === "OPERATION_BUSY")
    return new AppError(
      "OPERATION_BUSY",
      "Another VPN change is already running. Try again shortly.",
      409,
    );
  if (result.code === "VPN_CONFLICT")
    return new AppError(
      "INVALID_REQUEST",
      detail || "The VPN settings conflict with existing server networking.",
      409,
    );
  if (result.code === "VPN_NOT_INSTALLED")
    return new AppError(
      "INVALID_REQUEST",
      "Install the WireGuard gateway before managing devices.",
      409,
    );
  if (result.code === "VPN_DEVICE_NOT_FOUND")
    return new AppError("INVALID_REQUEST", "VPN device not found.", 404);
  if (result.code === "INVALID_REQUEST" || result.code === "INVALID_ACTION")
    return new AppError(
      "INVALID_REQUEST",
      "The VPN operation is not valid.",
      400,
    );
  return new AppError(
    "CLOUDPANEL_UNAVAILABLE",
    detail || "The server could not apply the VPN change.",
    502,
  );
}

// React memoizes within one server render; `scopedRead` memoizes within one
// route-handler request (React's cache is inactive there). Every new request
// still checks live CloudPanel authority; writes never use this path.
const readForRender = cache(
  async (action: "user" | "sites", username: string) =>
    scopedRead(`${action}:${username}`, async () => {
      await checkCloudPanelBroker();
      return invokeBroker({ action, username });
    }),
);

// The same per-request memo for one website: several checks in one request
// share one broker read, and any write clears it with the identity reads.
const readSiteForRender = cache(async (username: string, domain: string) =>
  scopedRead(`site:${username}:${domain}`, async () => {
    await checkCloudPanelBroker();
    return invokeBroker({ action: "site", username, domain });
  }),
);

// Bridge actions that cannot change accounts, roles or site assignments. Any
// other privileged call clears the request's memoized identity reads.
const IDENTITY_NEUTRAL_ACTIONS = new Set(["site-section"]);

// Matches MAX_BATCHED_SITE_SECTIONS in the bridge.
const MAX_BATCHED_SITE_SECTIONS = 4;

// Installed versions and maintenance state change rarely, and collecting them
// runs about 14 host tools.
const SERVER_INFO_CACHE_MS = 10 * 60_000;

export class LiveCloudPanelClient implements CloudPanelClient {
  private async bridge(
    input: Record<string, unknown>,
    timeout?: number,
    execution?: SiteSectionExecutionOptions,
  ): Promise<BridgeResult> {
    await checkCloudPanelBroker();
    if (IDENTITY_NEUTRAL_ACTIONS.has(String(input.action)))
      return refuseMoving(await invokeBroker(input, timeout, execution));
    clearScopedReads();
    try {
      return refuseMoving(await invokeBroker(input, timeout, execution));
    } finally {
      clearScopedReads();
    }
  }

  private privilegedError(result: BridgeResult, fallback: string) {
    const rootError = siteRootBridgeError(result);
    if (rootError) return rootError;
    if (result.code === "PHP_PORT_CONFLICT")
      return new AppError(
        "INVALID_REQUEST",
        "This PHP version's next website port is unavailable. Choose another installed PHP version. Existing websites have not been changed.",
        409,
      );
    if (result.code === "OPERATION_BUSY")
      return new AppError(
        "OPERATION_BUSY",
        "Another website operation is running. Try again shortly.",
        409,
      );
    if (result.code === "REQUEST_TIMEOUT")
      return new AppError(
        "REQUEST_TIMEOUT",
        "The server took too long to respond.",
        504,
      );
    const detail = result.message ?? "";
    const message = privilegedErrorMessage(detail, fallback);
    return new AppError("CLOUDPANEL_UNAVAILABLE", message, 422);
  }

  private sessionUser(session: CloudPanelSession) {
    if (!session.cliAuthenticated || !session.usernameHint)
      throw new AppError("SESSION_EXPIRED", "Your session has expired.", 401);
    return session.usernameHint;
  }

  // Site-write access: CloudPanel admins and site managers everywhere; panel
  // admins (overlay) only on sites assigned to them (which includes every site
  // they created, because creation auto-assigns).
  private async requireSiteAccess(session: CloudPanelSession, domain?: string) {
    const user = await this.getCurrentUser(session);
    if (user.canCreateSites) return { user, panelAdmin: false };
    if (!(await isPanelAdmin(user.username)))
      throw new AppError(
        "FORBIDDEN",
        "You do not have permission to modify websites.",
        403,
      );
    if (domain !== undefined) {
      const sites = await this.listSites(session);
      if (!sites.some((site) => site.domain === domain))
        throw new AppError("SITE_NOT_FOUND", "Website not found.", 404);
    }
    return { user, panelAdmin: true };
  }

  async login(input: {
    username: string;
    password: string;
  }): Promise<CloudPanelLoginResult> {
    const result = await this.bridge({ action: "login", ...input });
    if (!result.ok || !result.user)
      throw new AppError(
        "INVALID_CREDENTIALS",
        "The user name or password is incorrect.",
        401,
      );
    const session: CloudPanelSession = {
      cookies: {},
      usernameHint: result.user.username,
      userId: String(result.user.id),
      cliAuthenticated: true,
    };
    if (result.user.mfa)
      return {
        status: "two-factor-required",
        session: { ...session, pendingTwoFactor: true },
      };
    return { status: "authenticated", session, user: result.user };
  }

  async verifyTwoFactor(input: {
    session: CloudPanelSession;
    code: string;
  }): Promise<CloudPanelLoginResult> {
    if (!input.session.userId)
      throw new AppError(
        "SESSION_EXPIRED",
        "The verification challenge has expired. Sign in again.",
        401,
      );
    const username = this.sessionUser(input.session);
    const result = await this.bridge({
      action: "mfa",
      username,
      code: input.code,
    });
    if (!result.ok || !result.user)
      throw new AppError(
        "INVALID_TWO_FACTOR_CODE",
        "That verification code is not valid.",
        401,
      );
    if (String(result.user.id) !== input.session.userId)
      throw new AppError(
        "SESSION_EXPIRED",
        "The verification challenge has expired. Sign in again.",
        401,
      );
    return {
      status: "authenticated",
      session: { ...input.session, pendingTwoFactor: false },
      user: result.user,
    };
  }

  async getCurrentUser(session: CloudPanelSession) {
    const result = await readForRender("user", this.sessionUser(session));
    if (result.ok && result.user) return result.user;
    // The bridge's one answer for a missing or disabled account. Any other
    // refusal (a broker replaced during an update, a failed read) says nothing
    // about the account and must not end its sessions or connections.
    if (result.code === "INVALID_CREDENTIALS")
      throw new AppError(
        "SESSION_EXPIRED",
        "Your server account is no longer active.",
        401,
      );
    throw new AppError(
      "CLOUDPANEL_UNAVAILABLE",
      "The server could not check your account. Try again in a moment.",
      503,
    );
  }

  async listSites(session: CloudPanelSession) {
    const result = await readForRender("sites", this.sessionUser(session));
    if (!result.ok || !result.sites)
      throw new AppError(
        "CLOUDPANEL_UNAVAILABLE",
        "The server could not list websites.",
        503,
      );
    return result.sites;
  }

  async getSite(session: CloudPanelSession, domain: string) {
    const result = await readSiteForRender(
      this.sessionUser(session),
      domain.toLowerCase(),
    );
    // A bridge from before this action: search the full list instead.
    if (!result.ok && result.code === "INVALID_ACTION") {
      const normalized = domain.toLowerCase();
      return (
        (await this.listSites(session)).find(
          (site) => site.domain.toLowerCase() === normalized,
        ) ?? null
      );
    }
    if (!result.ok)
      throw new AppError(
        "CLOUDPANEL_UNAVAILABLE",
        "The server could not read this website.",
        503,
      );
    return ((result as { site?: CloudPanelSite | null }).site ?? null) || null;
  }

  async listUsers(session: CloudPanelSession) {
    const result = await this.bridge({
      action: "users",
      username: this.sessionUser(session),
    });
    if (!result.ok || !result.data || typeof result.data !== "object")
      throw new AppError(
        "FORBIDDEN",
        "Users are available to administrators only.",
        403,
      );
    return (result.data as { users?: CloudPanelUser[] }).users ?? [];
  }

  async manageUser(session: CloudPanelSession, input: Record<string, unknown>) {
    const current = await this.getCurrentUser(session);
    if (current.role !== "admin")
      throw new AppError(
        "FORBIDDEN",
        "Users are available to administrators only.",
        403,
      );
    const action = String(input.action ?? "");
    if (action === "add") {
      let sites = String(input.sites ?? "");
      // clpctl refuses `--role=user --sites=` (a restricted user must be
      // created with at least one site), but panel admins legitimately start
      // with none — they create their own. Borrow an existing site for the
      // add call, then clear the assignment through the bridge.
      const placeholder = String(input.role) === "user" && sites === "";
      if (placeholder) {
        const all = await this.listSites(session);
        if (!all.length)
          throw new AppError(
            "INVALID_REQUEST",
            "Create at least one website before adding restricted users.",
            400,
          );
        sites = all[0].domain;
      }
      const timezone = /^[A-Za-z0-9_+\-/]{1,64}$/.test(
        String(input.timezone ?? ""),
      )
        ? String(input.timezone)
        : "UTC";
      const created = await this.bridge(
        {
          action: "clpctl-user-add",
          username: this.sessionUser(session),
          targetUsername: String(input.username ?? ""),
          email: String(input.email ?? ""),
          firstName: String(input.firstName ?? ""),
          lastName: String(input.lastName ?? ""),
          password: String(input.password ?? ""),
          role: String(input.role ?? ""),
          sites: sites
            .split(",")
            .map((site) => site.trim())
            .filter(Boolean),
          timezone,
        },
        90_000,
      );
      if (!created.ok)
        throw this.privilegedError(
          created,
          "The server could not create the user.",
        );
      if (placeholder) {
        const cleared = await this.bridge({
          action: "manage-user",
          username: this.sessionUser(session),
          operation: {
            username: input.username,
            role: "user",
            status: true,
            sites: [],
          },
        });
        if (!cleared.ok)
          throw new AppError(
            "INVALID_REQUEST",
            "User was created but the placeholder site could not be removed.",
            400,
          );
      }
    } else if (action === "update") {
      const result = await this.bridge({
        action: "manage-user",
        username: this.sessionUser(session),
        operation: input,
      });
      if (!result.ok)
        throw new AppError(
          "INVALID_REQUEST",
          "User settings could not be updated.",
          400,
        );
    } else if (action === "reset-password") {
      const reset = await this.bridge({
        action: "clpctl-user-reset-password",
        username: this.sessionUser(session),
        targetUsername: String(input.username ?? ""),
        password: String(input.password ?? ""),
      });
      if (!reset.ok)
        throw this.privilegedError(
          reset,
          "The server could not reset the password.",
        );
    } else if (action === "delete") {
      const deleted = await this.bridge({
        action: "clpctl-user-delete",
        username: this.sessionUser(session),
        targetUsername: String(input.username ?? ""),
      });
      if (!deleted.ok)
        throw this.privilegedError(
          deleted,
          "The server could not delete the user.",
        );
    } else throw new AppError("INVALID_REQUEST", "Unknown user action.", 400);
  }

  async getSiteCreationOptions(
    session: CloudPanelSession,
  ): Promise<SiteCreationOptions> {
    const user = await this.getCurrentUser(session);
    if (!user.canCreateSites && !(await isPanelAdmin(user.username)))
      throw new AppError(
        "FORBIDDEN",
        "You do not have permission to create websites.",
        403,
      );
    let phpVersions: string[] = [];
    try {
      phpVersions = (await readdir("/etc/php"))
        .filter((v) => /^\d+\.\d+$/.test(v))
        .sort()
        .reverse();
    } catch {}
    const templates = await this.bridge({
      action: "clpctl-vhost-templates",
      username: this.sessionUser(session),
    });
    if (!templates.ok)
      throw this.privilegedError(
        templates,
        "The server could not list vhost templates.",
      );
    const vhostTemplates = Array.isArray(
      (templates.data as { templates?: unknown } | undefined)?.templates,
    )
      ? (templates.data as { templates: unknown[] }).templates.filter(
          (value): value is string => typeof value === "string",
        )
      : [];
    const reservedPorts = Array.isArray(
      (templates.data as { reservedPorts?: unknown } | undefined)
        ?.reservedPorts,
    )
      ? (templates.data as { reservedPorts: unknown[] }).reservedPorts.filter(
          (value): value is number =>
            Number.isInteger(value) &&
            Number(value) >= 1 &&
            Number(value) <= 65535,
        )
      : [];
    return {
      allowedTypes: [
        "php",
        "nodejs",
        "static",
        "python",
        "reverse-proxy",
        "docker",
      ],
      phpVersions,
      nodeVersions: ["22", "20", "18", "16", "14", "12"],
      pythonVersions: ["3.12", "3.10", "3.9"],
      vhostTemplates,
      reservedPorts,
    };
  }

  async createSite(
    session: CloudPanelSession,
    input: CreateSiteInput,
  ): Promise<CloudPanelSite> {
    const options = await this.getSiteCreationOptions(session);
    if (!options.allowedTypes.includes(input.type))
      throw new AppError(
        "INVALID_SITE_TYPE",
        "This site type is not supported.",
        400,
      );
    if (input.type === "php" && !options.phpVersions.includes(input.phpVersion))
      throw new AppError(
        "INVALID_RUNTIME_VERSION",
        "That PHP version is not installed.",
        400,
      );
    if (
      input.type === "nodejs" &&
      !options.nodeVersions.includes(input.nodeVersion)
    )
      throw new AppError(
        "INVALID_RUNTIME_VERSION",
        "That Node.js version is not supported.",
        400,
      );
    if (
      input.type === "python" &&
      !options.pythonVersions.includes(input.pythonVersion)
    )
      throw new AppError(
        "INVALID_RUNTIME_VERSION",
        "That Python version is not supported.",
        400,
      );
    try {
      const result = await this.bridge(
        {
          action: "clpctl-site-create",
          username: this.sessionUser(session),
          panelAdmin: await isPanelAdmin(this.sessionUser(session)),
          site: input,
        },
        90_000,
      );
      if (!result.ok)
        throw this.privilegedError(
          result,
          "The server could not create the website.",
        );
      return createdSiteFromBridge(result, input.domain);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        "SITE_CREATION_FAILED",
        "The server could not create the website.",
        502,
      );
    }
  }

  async updateSite(
    session: CloudPanelSession,
    domain: string,
    input: {
      applicationRootDirectory?: string;
      rootDirectory?: string;
      runtimeVersion?: string;
      appPort?: number;
      reverseProxyUrl?: string;
      endpointParentDomain?: string;
    },
  ) {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const { applicationRootDirectory, endpointParentDomain, ...settings } =
      input;
    const result = await this.bridge(
      {
        action: "update-site",
        username: this.sessionUser(session),
        domain,
        applicationRootDirectory,
        endpointParentDomain,
        settings,
        panelAdmin,
      },
      // A runtime change can install a Node.js version first, which takes far
      // longer than the default limit; a timed-out call would still finish
      // on the server while the user is told it failed.
      "runtimeVersion" in settings && settings.runtimeVersion ? 10 * 60_000 : undefined,
    );
    if (!result.ok)
      throw this.privilegedError(
        result,
        siteUpdateErrorMessage(
          result,
          "The server could not update the website.",
        ),
      );
    if (!result.site)
      throw new AppError(
        "SITE_UPDATE_FAILED",
        "The server could not update the website.",
        502,
      );
    return result.site;
  }

  async deleteSite(session: CloudPanelSession, domain: string) {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const result = await this.bridge(
      {
        action: "clpctl-site-delete",
        username: this.sessionUser(session),
        domain,
        panelAdmin,
      },
      1_850_000,
    );
    if (!result.ok)
      throw this.privilegedError(
        result,
        "The server could not delete the website.",
      );
  }

  async assignSite(session: CloudPanelSession, domain: string) {
    const result = await this.bridge({
      action: "assign-site",
      username: this.sessionUser(session),
      domain,
    });
    if (!result.ok)
      throw new AppError(
        "SITE_UPDATE_FAILED",
        "The website could not be assigned to your account.",
        502,
      );
  }

  async getSiteSection(
    session: CloudPanelSession,
    domain: string,
    section: string,
  ) {
    const applicationRootDirectory = await getSiteRootOverride(domain);
    const result = await this.bridge({
      action: "site-section",
      username: this.sessionUser(session),
      domain,
      section,
      applicationRootDirectory,
    });
    if (!result.ok) {
      const rootError = siteRootBridgeError(result);
      if (rootError) throw rootError;
      throw new AppError(
        "SITE_NOT_FOUND",
        "Website section could not be loaded.",
        404,
      );
    }
    return result.data;
  }

  /** Reads up to four sections of one website with a single broker launch. */
  async getSiteSections(
    session: CloudPanelSession,
    domain: string,
    sections: string[],
  ): Promise<Record<string, unknown>> {
    if (
      sections.length < 1 ||
      sections.length > MAX_BATCHED_SITE_SECTIONS ||
      new Set(sections).size !== sections.length
    )
      throw new AppError(
        "INVALID_REQUEST",
        "Request between one and four distinct website sections.",
        400,
      );
    if (sections.length === 1)
      return {
        [sections[0]]: await this.getSiteSection(session, domain, sections[0]),
      };
    const applicationRootDirectory = await getSiteRootOverride(domain);
    const result = await this.bridge({
      action: "site-section",
      username: this.sessionUser(session),
      domain,
      sections,
      applicationRootDirectory,
    });
    const data = result.data as Record<string, unknown> | undefined;
    if (
      !result.ok ||
      !data ||
      typeof data !== "object" ||
      !sections.every((section) => Object.hasOwn(data, section))
    ) {
      const rootError = siteRootBridgeError(result);
      if (rootError) throw rootError;
      throw new AppError(
        "SITE_NOT_FOUND",
        "Website section could not be loaded.",
        404,
      );
    }
    return Object.fromEntries(
      sections.map((section) => [section, data[section]]),
    );
  }

  async manageSiteSection(
    session: CloudPanelSession,
    domain: string,
    section: string,
    input: Record<string, unknown>,
    execution?: SiteSectionExecutionOptions,
  ) {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const applicationRootDirectory = await getSiteRootOverride(domain);
    const action = String(input.action ?? "");
    if (panelAdmin && section === "databases" && action === "delete") {
      // clpctl db:delete is addressed by database name alone, so confirm the
      // database actually belongs to this (already authorized) site first.
      const data = (await this.getSiteSection(
        session,
        domain,
        "databases",
      )) as {
        items?: { name?: string }[];
      };
      if (!data?.items?.some((item) => item.name === String(input.name)))
        throw new AppError(
          "FORBIDDEN",
          "That database does not belong to this website.",
          403,
        );
    }
    if (section === "databases" && action.startsWith("exposure-")) {
      const result = await this.bridge(
        {
          action: "database-gateway",
          username: this.sessionUser(session),
          domain,
          panelAdmin,
          operation: input,
        },
        90_000,
      );
      if (!result.ok) throw siteSectionBridgeError(result);
      // An endpoint may now exist: return the gateway check to five minutes.
      void import("@/server/system/database-gateway-scheduler")
        .then((module) => module.wakeDatabaseGatewayScheduler())
        .catch(() => undefined);
      return result.data;
    } else if (
      section === "databases" &&
      (action === "rotate-password" || action === "import")
    ) {
      // An import first takes a database-only backup, then loads the dump,
      // so it may run as long as a backup.
      const result = await this.bridge(
        {
          action: "database-tools",
          username: this.sessionUser(session),
          domain,
          panelAdmin,
          operation: input,
        },
        action === "import" ? SITE_SECTION_TIMEOUTS.backups : 90_000,
      );
      if (!result.ok) throw siteSectionBridgeError(result);
      return result.data;
    } else if (section === "databases" && action === "add") {
      const result = await this.bridge(
        {
          action: "clpctl-db-add",
          username: this.sessionUser(session),
          domain,
          panelAdmin,
          databaseName: String(input.name ?? ""),
          databaseUsername: String(input.username ?? ""),
          password: String(input.password ?? ""),
        },
        90_000,
      );
      if (!result.ok)
        throw this.privilegedError(
          result,
          "The server could not create the database.",
        );
    } else if (section === "databases" && action === "delete") {
      const result = await this.bridge(
        {
          action: "clpctl-db-delete",
          username: this.sessionUser(session),
          domain,
          panelAdmin,
          databaseName: String(input.name ?? ""),
        },
        90_000,
      );
      if (!result.ok)
        throw this.privilegedError(
          result,
          "The server could not delete the database.",
        );
    } else if (section === "databases" && action === "manage-login") {
      // One-time phpMyAdmin sign-on: the broker writes the database user's
      // credentials into an expiring token file readable only by the
      // database-manager site; the browser receives just the random token.
      const managerUrl = await getDatabaseManagerUrl();
      if (!managerUrl)
        throw new AppError(
          "INVALID_REQUEST",
          "No database manager is configured on this server.",
          400,
        );
      const result = await this.bridge(
        {
          action: "db-signon",
          username: this.sessionUser(session),
          domain,
          panelAdmin,
          databaseName: String(input.name ?? ""),
          managerDomain: new URL(managerUrl).hostname,
        },
        30_000,
      );
      if (!result.ok)
        throw this.privilegedError(
          result,
          "The phpMyAdmin sign-in could not be prepared.",
        );
      const signon = result.data as { token?: string; db?: string };
      if (!signon?.token)
        throw new AppError(
          "SITE_UPDATE_FAILED",
          "The phpMyAdmin sign-in could not be prepared.",
          502,
        );
      return {
        url: `${managerUrl}/signon.php?token=${encodeURIComponent(signon.token)}`,
      };
    } else if (section === "certificates" && action === "lets-encrypt") {
      const result = await this.bridge(
        {
          action: "clpctl-cert-install",
          username: this.sessionUser(session),
          domain,
          panelAdmin,
          subjectAlternativeNames: input.subjectAlternativeName
            ? String(input.subjectAlternativeName)
                .split(",")
                .map((name) => name.trim())
                .filter(Boolean)
            : [],
        },
        90_000,
      );
      if (!result.ok) {
        const error = this.privilegedError(
          result,
          "The server could not install the certificate.",
        );
        if (error.code !== "CLOUDPANEL_UNAVAILABLE") throw error;
        throw new AppError(
          "CLOUDPANEL_UNAVAILABLE",
          certificateIssueErrorMessage(result.message ?? ""),
          422,
        );
      }
    } else {
      // Site actions (npm install, builds, docker compose…) legitimately run
      // for minutes; everything else stays on the short default timeout.
      const result = await this.bridge(
        {
          action: "manage-section",
          username: this.sessionUser(session),
          domain,
          section,
          operation: input,
          panelAdmin,
          applicationRootDirectory,
          operationId: execution?.operationId,
        },
        section === "git" &&
          Array.isArray(input.deployOperations) &&
          input.deployOperations.length > 0
          ? SITE_SECTION_TIMEOUTS.actions
          : siteSectionTimeout(section),
        execution,
      );
      if (!result.ok) throw siteSectionBridgeError(result);
      if (result.data !== undefined) return result.data;
    }
    return this.getSiteSection(session, domain, section);
  }

  async manageSiteRelease(
    session: CloudPanelSession,
    domain: string,
    operation: SiteReleaseOperation,
    execution?: SiteSectionExecutionOptions,
  ) {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const applicationRootDirectory = await getSiteRootOverride(domain);
    const result = await this.bridge(
      {
        action: "site-release",
        username: this.sessionUser(session),
        domain,
        panelAdmin,
        applicationRootDirectory,
        operation,
        operationId: execution?.operationId,
      },
      SITE_SECTION_TIMEOUTS.actions,
      execution,
    );
    if (!result.ok) throw siteSectionBridgeError(result);
    return result.data;
  }

  async manageSiteRecovery(
    session: CloudPanelSession,
    domain: string,
    operation: SiteRecoveryOperation,
    execution?: SiteSectionExecutionOptions,
  ) {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const applicationRootDirectory = await getSiteRootOverride(domain);
    const result = await this.bridge(
      {
        action: "site-recovery",
        username: this.sessionUser(session),
        domain,
        panelAdmin,
        applicationRootDirectory,
        operation,
        operationId: execution?.operationId,
      },
      SITE_SECTION_TIMEOUTS.actions,
      execution,
    );
    if (!result.ok) throw siteSectionBridgeError(result);
    return result.data;
  }

  async manageSiteDatastore(
    session: CloudPanelSession,
    domain: string,
    operation: SiteDatastoreOperation,
    execution?: SiteSectionExecutionOptions,
  ) {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const applicationRootDirectory = await getSiteRootOverride(domain);
    const result = await this.bridge(
      {
        action: "site-datastore",
        username: this.sessionUser(session),
        domain,
        panelAdmin,
        applicationRootDirectory,
        operation,
        operationId: execution?.operationId,
      },
      SITE_SECTION_TIMEOUTS.actions,
      execution,
    );
    if (!result.ok) throw siteSectionBridgeError(result);
    return result.data;
  }

  async manageSiteEndpoint(
    session: CloudPanelSession,
    domain: string,
    operation: SiteEndpointOperation,
  ): Promise<SiteEndpointResult> {
    const { panelAdmin } = await this.requireSiteAccess(session, domain);
    const result = await this.bridge({
      action: "site-endpoint",
      username: this.sessionUser(session),
      domain,
      operation,
      panelAdmin,
    });
    if (!result.ok || !result.data)
      throw this.privilegedError(
        result,
        "The project endpoint could not be inspected.",
      );
    return result.data as SiteEndpointResult;
  }

  async getServerResources(session: CloudPanelSession) {
    const [siteRoots, siteTypes] = await Promise.all([
      getSiteRootOverrides(),
      getSiteTypeOverrides(),
    ]);
    const result = await this.bridge(
      {
        action: "server-resources",
        username: this.sessionUser(session),
        siteRoots,
        siteTypes,
      },
      60_000,
    );
    if (!result.ok || !result.data)
      throw new AppError(
        "FORBIDDEN",
        "Server resources are available to administrators only.",
        403,
      );
    return result.data as ServerResources;
  }

  async getServerStorage(session: CloudPanelSession, refresh = false) {
    const [siteRoots, siteTypes] = await Promise.all([
      getSiteRootOverrides(),
      getSiteTypeOverrides(),
    ]);
    const result = await this.bridge(
      {
        action: "server-storage",
        username: this.sessionUser(session),
        siteRoots,
        siteTypes,
        refresh,
      },
      310_000,
    );
    if (!result.ok || !result.data)
      throw new AppError(
        "CLOUDPANEL_UNAVAILABLE",
        "The server storage analysis could not be completed.",
        503,
      );
    return result.data as ServerStorageBreakdown;
  }

  async reclaimServerStorage(session: CloudPanelSession) {
    const [siteRoots, siteTypes] = await Promise.all([
      getSiteRootOverrides(),
      getSiteTypeOverrides(),
    ]);
    const result = await this.bridge(
      {
        action: "server-storage-reclaim",
        username: this.sessionUser(session),
        siteRoots,
        siteTypes,
      },
      1_810_000,
    );
    if (!result.ok || !result.data)
      throw new AppError(
        "CLOUDPANEL_UNAVAILABLE",
        "Safe build-cache cleanup could not be completed.",
        503,
      );
    return result.data as ServerStorageCleanupResult;
  }

  async getServerInfo(session: CloudPanelSession) {
    // Software inventory launches many host tools. Share it briefly, but check
    // live authority before serving either cached data or an in-flight result.
    const user = await this.getCurrentUser(session);
    if (
      !["admin", "site-manager"].includes(user.role ?? "") ||
      user.status === false
    )
      throw new AppError(
        "FORBIDDEN",
        "Server information is available to administrators only.",
        403,
      );
    if (caches.serverInfo && caches.serverInfo.expiresAt > Date.now())
      return caches.serverInfo.value;
    caches.pendingServerInfo ??= this.bridge(
      { action: "server-info", username: this.sessionUser(session) },
      60_000,
    )
      .then((result) => {
        if (!result.ok || !result.data)
          throw new AppError(
            "FORBIDDEN",
            "Server information is available to administrators only.",
            403,
          );
        const value = result.data as ServerInfo;
        caches.serverInfo = {
          value,
          expiresAt: Date.now() + SERVER_INFO_CACHE_MS,
        };
        return value;
      })
      .finally(() => {
        caches.pendingServerInfo = undefined;
      });
    return caches.pendingServerInfo;
  }

  async getVpnState(session: CloudPanelSession) {
    const result = await this.bridge(
      { action: "vpn-status", username: this.sessionUser(session) },
      60_000,
    );
    if (!result.ok || !result.data) throw vpnBridgeError(result);
    return result.data as VpnState;
  }

  async manageVpn(session: CloudPanelSession, input: VpnManageInput) {
    const result = await this.bridge(
      {
        action: "vpn-manage",
        username: this.sessionUser(session),
        operation: input,
      },
      input.action === "install" ? 620_000 : 90_000,
    );
    if (!result.ok || !result.data) throw vpnBridgeError(result);
    return result.data as VpnManageResult;
  }

  async manageSiteMove(session: CloudPanelSession, input: SiteMoveOperation) {
    const result = await this.bridge(
      {
        action: "site-move",
        username: this.sessionUser(session),
        ...input,
      },
      110_000,
    );
    if (!result.ok) throw siteMoveBridgeError(result);
    return result.data;
  }

  async manageAccountSsh(
    session: CloudPanelSession,
    input: import("@/types/cloudpanel").AccountSshOperation,
  ) {
    const user = await this.getCurrentUser(session);
    if (user.role !== "admin" || user.status === false)
      throw new AppError(
        "FORBIDDEN",
        "Unix account SSH administration requires a live Super Admin account.",
        403,
      );
    const result = await this.bridge({
      action: "account-ssh",
      username: this.sessionUser(session),
      operation: input,
    });
    if (!result.ok || !result.data)
      throw this.privilegedError(
        result,
        "The Unix account SSH authorization could not be updated.",
      );
    return result.data as import("@/types/cloudpanel").AccountSshTarget & {
      authorizationId?: string;
    };
  }

  async updateProfile(session: CloudPanelSession, input: UpdateProfileInput) {
    const username = this.sessionUser(session);
    if (input.action === "change-password") {
      // Verify the current password before resetting; clpctl itself has no
      // notion of "change with verification".
      const check = await this.bridge({
        action: "login",
        username,
        password: input.currentPassword,
      });
      if (!check.ok)
        throw new AppError(
          "INVALID_CREDENTIALS",
          "Your current password is incorrect.",
          401,
        );
      const reset = await this.bridge({
        action: "clpctl-user-reset-password",
        username,
        targetUsername: username,
        password: input.newPassword,
        selfService: true,
      });
      if (!reset.ok)
        throw this.privilegedError(
          reset,
          "The server could not change your password.",
        );
      return this.getCurrentUser(session);
    }
    const result = await this.bridge({
      action: "update-profile",
      username,
      profile: {
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email,
        timezone: input.timezone,
      },
    });
    if (!result.ok || !result.user)
      throw new AppError(
        "INVALID_REQUEST",
        "Your profile could not be updated.",
        400,
      );
    return result.user;
  }

  async verifyPassword(session: CloudPanelSession, password: string) {
    const result = await this.bridge({
      action: "login",
      username: this.sessionUser(session),
      password,
    });
    if (!result.ok)
      throw new AppError(
        "INVALID_CREDENTIALS",
        "Your current password is incorrect.",
        401,
      );
  }

  async manageMfa(
    session: CloudPanelSession,
    input: { action: "enable" | "disable"; secret?: string; code: string },
  ) {
    const result = await this.bridge({
      action: "manage-mfa",
      username: this.sessionUser(session),
      operation: input,
    });
    if (!result.ok || !result.user)
      throw new AppError(
        result.code === "INVALID_TWO_FACTOR_CODE"
          ? "INVALID_TWO_FACTOR_CODE"
          : "INVALID_REQUEST",
        result.code === "INVALID_TWO_FACTOR_CODE"
          ? "That verification code is not valid."
          : result.message || "Two-factor authentication could not be changed.",
        result.code === "INVALID_TWO_FACTOR_CODE" ? 401 : 400,
      );
    return result.user;
  }

  async logout() {}
}
