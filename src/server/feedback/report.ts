import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod4";
import type { PanelActor } from "@/server/auth/site-access";
import { REGISTRY_ORIGIN } from "@/server/registration/client";
import { loadRegistrationState } from "@/server/registration/store";
import { rateLimit } from "@/server/security/request";
import { MAX_SAVED_REPORTS, reportStore, type SavedReport } from "./store";

const RETRY_WINDOW_MS = 24 * 60 * 60_000;
const GIVE_UP_AFTER_MS = 14 * 24 * 60 * 60_000;

const detail = z.string().trim().min(1).max(2000).optional();
export const issueReportSchema = z
  .object({
    category: z.enum(["bug", "limitation", "improvement"]),
    title: z.string().trim().min(1).max(160),
    description: z.string().trim().min(1).max(4000),
    toolName: z
      .string()
      .trim()
      .max(100)
      .regex(/^panelavo_[a-z0-9_]+$/)
      .optional(),
    steps: detail,
    expected: detail,
    actual: detail,
    workaround: detail,
    client: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const receiptSchema = z
  .object({
    reportId: z.string().uuid(),
    category: z.enum(["bug", "limitation", "improvement"]),
    createdAt: z.iso.datetime(),
    duplicate: z.boolean(),
    status: z.literal("received"),
  })
  .strict();

// Defense in depth: callers must still send a concise, sanitized finding.
function redact(value: string) {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:[^\r\n]*/gi,
      "[REDACTED HEADER]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "[REDACTED AUTHORIZATION]")
    .replace(
      /\b[A-Z_][A-Z0-9_]*(?:\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/g,
      "[REDACTED ENV]",
    )
    .replace(
      /\b(password|passwd|token|secret|api[_-]?key|access[_-]?key|client[_-]?secret)\b(["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;\r\n]+)/gi,
      "$1$2[REDACTED]",
    )
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, "[REDACTED KEY]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED TOKEN]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
}

type Registration = Awaited<ReturnType<typeof loadRegistrationState>>;

/** Reports leave this server only when a Super Admin connected it to Panelavo Cloud. */
function sharingEnabled(registration: Registration) {
  return Boolean(
    registration.enabled &&
      registration.installationId &&
      registration.token &&
      !registration.pendingCode &&
      !registration.pendingCleanup &&
      registration.lastSuccessfulReportAt,
  );
}

async function send(
  registration: Registration,
  report: SavedReport,
  fetcher: typeof fetch,
): Promise<Pick<SavedReport, "delivery" | "cloudReportId">> {
  try {
    const response = await fetcher(
      `${REGISTRY_ORIGIN}/api/v1/installations/${registration.installationId}/feedback`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${registration.token}`,
        },
        body: JSON.stringify({ ...report.fields, version: report.version }),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // A refusal will not change by itself; an outage or rate limit will.
      return {
        delivery:
          response.status === 429 || response.status >= 500
            ? "waiting"
            : "local",
      };
    }
    const receipt = receiptSchema.parse(await response.json());
    if (receipt.category !== report.fields.category)
      throw new Error("Unexpected report category.");
    return { delivery: "sent", cloudReportId: receipt.reportId };
  } catch {
    // The Cloud recognizes a repeated report for 24 hours, so retrying an
    // unconfirmed delivery does not file it twice.
    return { delivery: "waiting" };
  }
}

function saveDelivery(
  id: string,
  result: Pick<SavedReport, "delivery" | "cloudReportId">,
) {
  return reportStore.mutate((reports) => {
    const report = reports.find((candidate) => candidate.id === id);
    if (report) Object.assign(report, result);
  });
}

const deliveryMessage = {
  sent: "Panelavo received this report.",
  waiting:
    "Saved on this panel. It will be sent to Panelavo automatically; do not submit it again.",
  local:
    "Saved on this panel for its Super Admin. This panel does not share reports with Panelavo.",
} as const;

function receipt(report: SavedReport, duplicate: boolean) {
  return {
    reportId: report.cloudReportId ?? report.id,
    category: report.fields.category,
    createdAt: report.createdAt,
    duplicate,
    status: report.delivery === "sent" ? ("received" as const) : ("saved" as const),
    message: deliveryMessage[report.delivery],
  };
}

/**
 * Saves a report first and then shares it when this panel is connected to
 * Panelavo Cloud, so submitting never fails because the Cloud is away.
 */
export async function reportPanelavoIssue(
  actor: PanelActor,
  values: unknown,
  fetcher: typeof fetch = fetch,
) {
  const input = issueReportSchema.parse(values);
  rateLimit(`feedback:${actor.user.id}`, 20, 60 * 60_000);
  const [registration, manifest] = await Promise.all([
    loadRegistrationState(),
    readFile(join(process.cwd(), "package.json"), "utf8").then(
      (text) => JSON.parse(text) as { version?: unknown },
    ),
  ]);
  const fields = Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      key === "category" || key === "toolName" ? value : redact(String(value)),
    ]),
  ) as SavedReport["fields"];
  const now = Date.now();
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(fields))
    .digest("hex");
  const sharing = sharingEnabled(registration);
  const { report, duplicate } = await reportStore.mutate((reports) => {
    const known = reports.find(
      (candidate) =>
        candidate.userId === String(actor.user.id) &&
        candidate.fingerprint === fingerprint &&
        now - Date.parse(candidate.createdAt) < RETRY_WINDOW_MS,
    );
    if (known) return { report: { ...known }, duplicate: true };
    const saved: SavedReport = {
      id: randomUUID(),
      createdAt: new Date(now).toISOString(),
      userId: String(actor.user.id),
      username: actor.user.username,
      fingerprint,
      version:
        typeof manifest.version === "string" ? manifest.version : "unknown",
      fields,
      delivery: sharing ? "waiting" : "local",
    };
    reports.push(saved);
    reports.splice(0, Math.max(0, reports.length - MAX_SAVED_REPORTS));
    return { report: { ...saved }, duplicate: false };
  });
  if (duplicate || !sharing) return receipt(report, duplicate);
  const result = await send(registration, report, fetcher);
  await saveDelivery(report.id, result);
  return receipt({ ...report, ...result }, false);
}

/** Retries reports that could not be delivered. Runs with the hourly Cloud check. */
export async function deliverWaitingReports(fetcher: typeof fetch = fetch) {
  const registration = await loadRegistrationState();
  if (!sharingEnabled(registration)) return;
  const waiting = (await reportStore.load()).filter(
    (report) => report.delivery === "waiting",
  );
  // The Cloud accepts 20 an hour from one panel; leave room for new reports.
  for (const report of waiting.slice(0, 10)) {
    const expired = Date.now() - Date.parse(report.createdAt) > GIVE_UP_AFTER_MS;
    const result = expired
      ? { delivery: "local" as const }
      : await send(registration, report, fetcher);
    if (result.delivery === "waiting") return;
    await saveDelivery(report.id, result);
  }
}
