import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

const MAX_REPORTS = 2_000;
const optionalText = (length) => z.string().trim().min(1).max(length).optional();
export const feedbackSchema = z.object({
  category: z.enum(["bug", "limitation", "improvement"]),
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(4000),
  toolName: z.string().trim().max(100).regex(/^panelavo_[a-z0-9_]+$/).optional(),
  steps: optionalText(2000),
  expected: optionalText(2000),
  actual: optionalText(2000),
  workaround: optionalText(2000),
  client: optionalText(100),
  version: optionalText(100),
  serverId: z.string().uuid().optional(),
}).strict();
export const installationFeedbackSchema = feedbackSchema.omit({ serverId: true });

export function redactFeedback(value) {
  return value
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]")
    .replace(/(^|\r?\n)([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie)[ \t]*:[ \t]*)[^\r\n]*/gi, "$1$2[REDACTED]")
    .replace(/(^|\r?\n)([ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*)[^\r\n]*/g, "$1$2[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "[REDACTED AUTHORIZATION]")
    .replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, "[REDACTED TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED TOKEN]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/(["']?(?:[A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)|password|token|secret|api[_-]?key|authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, "$1[REDACTED]");
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const receipt = (report, duplicate) => ({ reportId: report.id, category: report.category, createdAt: report.createdAt, duplicate, status: "received" });

// Authorization is rechecked inside the serialized durable mutation. No report
// can acquire server capabilities or cause a remote website operation.
export async function submitFeedback({ store, input, authorize, now = Date.now() }) {
  const parsed = feedbackSchema.safeParse(input);
  if (!parsed.success) throw fail(400, "Use a valid report category and bounded, plain-text report fields.");
  const data = Object.fromEntries(Object.entries(parsed.data).map(([key, value]) => [key, key === "serverId" || key === "toolName" || key === "category" ? value : redactFeedback(value)]));
  return store.mutate((state) => {
    const reporter = authorize(state, data);
    const reporterKey = reporter.accountId ? `account:${reporter.accountId}` : `installation:${reporter.installationId}`;
    state.feedbackReports ??= [];
    const fingerprint = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const duplicate = state.feedbackReports.find((report) => report.reporterKey === reporterKey && report.fingerprint === fingerprint && now - Date.parse(report.createdAt) < 24 * 60 * 60_000);
    if (duplicate) return receipt(duplicate, true);
    if (state.feedbackReports.filter((report) => report.reporterKey === reporterKey && now - Date.parse(report.createdAt) < 60 * 60_000).length >= 20)
      throw fail(429, "Report limit reached. Try again after one hour; continue the user's task where possible.");
    const report = { id: randomUUID(), ...data, ...reporter, reporterKey, fingerprint, status: "received", createdAt: new Date(now).toISOString() };
    state.feedbackReports.push(report);
    // Assistants submit these on their own, so bound the inbox: finished
    // reports make room first, then the oldest.
    while (state.feedbackReports.length > MAX_REPORTS) {
      const finished = state.feedbackReports.findIndex((item) => item.status === "resolved");
      state.feedbackReports.splice(Math.max(finished, 0), 1);
    }
    return receipt(report, false);
  });
}

export function accountFeedbackAuthorization(auth) {
  return (state, data) => {
    const account = state.accounts.find((row) => row.id === auth.accountId && row.sessionVersion === auth.sessionVersion);
    if (!account) throw fail(401, "Your Panelavo account connection expired. Connect the app again.");
    if (data.serverId && !state.connections.some((row) => row.id === data.serverId && row.accountId === account.id && row.status !== "disconnected"))
      throw fail(403, "This server is not currently connected to your Panelavo account.");
    return { accountId: account.id, source: "cloud-mcp" };
  };
}
