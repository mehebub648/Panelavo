import { jsonStore } from "@/server/storage/json-store";

export type ReportCategory = "bug" | "limitation" | "improvement";

/** One sanitized report an AI assistant or user submitted on this panel. */
export type SavedReport = {
  id: string;
  createdAt: string;
  userId: string;
  username: string;
  fingerprint: string;
  version: string;
  fields: Record<string, string> & { category: ReportCategory; title: string };
  /**
   * sent: Panelavo confirmed it. waiting: it will be retried.
   * local: it stays on this panel, because sharing is off or was refused.
   */
  delivery: "sent" | "waiting" | "local";
  cloudReportId?: string;
};

export const MAX_SAVED_REPORTS = 200;

const isReport = (value: unknown): value is SavedReport => {
  const report = value as SavedReport | null;
  return Boolean(
    report &&
      typeof report === "object" &&
      typeof report.id === "string" &&
      typeof report.createdAt === "string" &&
      typeof report.fields?.title === "string",
  );
};

export const reportStore = jsonStore<SavedReport[]>(
  "ai-reports.json",
  () => [],
  (value) => (Array.isArray(value) ? value.filter(isReport) : []),
);

/** Newest first, for the Super Admin's AI access page. */
export async function listSavedReports() {
  await reportStore.settled();
  return (await reportStore.load())
    .map(({ fingerprint: _fingerprint, ...report }) => report)
    .reverse();
}
