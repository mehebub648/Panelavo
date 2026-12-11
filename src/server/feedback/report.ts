import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod4";
import type { PanelActor } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import { REGISTRY_ORIGIN } from "@/server/registration/client";
import { loadRegistrationState } from "@/server/registration/store";
import { rateLimit } from "@/server/security/request";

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

export async function reportPanelavoIssue(
  actor: PanelActor,
  values: unknown,
  fetcher: typeof fetch = fetch,
) {
  const input = issueReportSchema.parse(values);
  rateLimit(`feedback:${actor.user.id}`, 20, 60 * 60_000);
  const registration = await loadRegistrationState();
  if (
    !registration.enabled ||
    !registration.installationId ||
    !registration.token ||
    registration.pendingCode ||
    registration.pendingCleanup ||
    !registration.lastSuccessfulReportAt
  )
    throw new AppError(
      "INVALID_REQUEST",
      "Reporting from this server requires an active Panelavo Cloud installation registration. A Super Admin can configure it in Settings; Cloud plugin clients can use their direct panelavo_report_issue tool instead.",
      409,
    );
  const manifest = JSON.parse(
    await readFile(join(process.cwd(), "package.json"), "utf8"),
  ) as { version?: unknown };
  if (typeof manifest.version !== "string")
    throw new AppError(
      "INTERNAL_ERROR",
      "The Panelavo version is unavailable.",
      503,
    );
  const sanitized = Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      typeof value === "string" && key !== "category" && key !== "toolName"
        ? redact(value)
        : value,
    ]),
  );
  let response: Response;
  try {
    response = await fetcher(
      `${REGISTRY_ORIGIN}/api/v1/installations/${registration.installationId}/feedback`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${registration.token}`,
        },
        body: JSON.stringify({ ...sanitized, version: manifest.version }),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      },
    );
  } catch {
    throw new AppError(
      "REMOTE_ERROR",
      "Panelavo Cloud report delivery could not be confirmed. Do not claim it was filed or retry repeatedly.",
      502,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AppError(
      "REMOTE_ERROR",
      `Panelavo Cloud did not accept the report (HTTP ${response.status}).`,
      response.status === 429 ? 429 : 502,
    );
  }
  try {
    const receipt = receiptSchema.parse(await response.json());
    if (receipt.category !== input.category)
      throw new Error("Unexpected report category.");
    return receipt;
  } catch {
    throw new AppError(
      "REMOTE_ERROR",
      "Panelavo Cloud returned an invalid report receipt. Report delivery is unconfirmed.",
      502,
    );
  }
}
