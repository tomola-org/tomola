import { and, eq, inArray, or } from "drizzle-orm";
import type { Db, Tx } from "./db/client.server";
import { drafts, draftTranslationReports, draftTranslationRetryUses, jobs, translationReports, translationRevisions } from "./db/schema";
import { draftTranslationFingerprint, draftTranslationStatus, draftTranslationTarget, topicDraftForTranslation, type DraftTranslationRow, type TranslationDraft } from "./draft-translations.server";
import type { Lang } from "./languages";
import { getBudgetState, isRetryConfigured, type LlmOptions } from "./llm/index.server";
import { currentRetryCaps } from "./llm/retry-caps.server";
import { budgetAllows } from "./llm/usage-policy";
import { enqueue } from "./jobs/queue.server";
import { hitMemberLimit } from "./rate-limit.server";
import { MAX_EXCERPT_LENGTH, MAX_NOTE_LENGTH, withinRetryCaps } from "./translation-reports.server";

export const DRAFT_RETRY_JOB = "retranslate_draft_report";
export type DraftTranslationReport = typeof draftTranslationReports.$inferSelect;
type Fingerprint = { sourceHash: string; termsHash: string };

export function draftReportFingerprint(id: number, lang: Lang, fingerprint: Fingerprint) {
  return and(eq(draftTranslationReports.draftId, id), eq(draftTranslationReports.lang, lang),
    eq(draftTranslationReports.sourceHash, fingerprint.sourceHash), eq(draftTranslationReports.termsHash, fingerprint.termsHash));
}

const retryActive = inArray(jobs.status, ["queued", "running"]);

export async function hasPendingDraftReport(db: Db, id: number, lang: Lang, fingerprint: Fingerprint) {
  const [report] = await db.select({ id: draftTranslationReports.id }).from(draftTranslationReports)
    .innerJoin(jobs, eq(jobs.id, draftTranslationReports.retryJobId))
    .where(and(draftReportFingerprint(id, lang, fingerprint), eq(draftTranslationReports.state, "pending"), retryActive)).limit(1);
  return !!report;
}

export async function loadDraftTranslationReports(db: Db, id: number, targets: (Fingerprint & { lang: Lang })[]): Promise<DraftTranslationReport[]> {
  if (!targets.length) return [];
  const rows = await db.select({ report: draftTranslationReports, active: retryActive }).from(draftTranslationReports)
    .leftJoin(jobs, eq(jobs.id, draftTranslationReports.retryJobId))
    .where(or(...targets.map(target => draftReportFingerprint(id, target.lang, target))));
  return rows.map(({ report, active }) => report.state === "pending" && !active
    ? { ...report, state: "open", failed: true } : report);
}

export async function changeDraftTranslationReport(
  db: Db, authorId: string, draftId: number, target: unknown,
  input: { intent: "report" | "report-details" | "withdraw"; field: string; excerpt: string; note: string; reportId: number | null; fingerprint?: Fingerprint; generation?: number | null },
  opts: LlmOptions = {},
) {
  return db.transaction(async tx => {
    const [draft] = await tx.select().from(drafts).where(topicDraftForTranslation(draftId, authorId)).for("update");
    const lang = draft && draftTranslationTarget(draft, target, opts.env);
    if (!draft || !lang) return { error: "not_found" } as const;
    const { field, intent } = input;
    if (field !== "body" && field !== "title") return { error: "invalid_field" } as const;
    const now = opts.now ?? new Date();
    if (intent !== "withdraw" && !(await hitMemberLimit(tx, "translation-report", authorId, now)).allowed) return { error: "rate_limited" } as const;
    const excerpt = input.excerpt.trim();
    const note = input.note.trim();
    if (excerpt.length > MAX_EXCERPT_LENGTH || note.length > MAX_NOTE_LENGTH || excerpt.includes("\0") || note.includes("\0")) return { error: "too_long" } as const;
    const { current, reports } = await draftTranslationStatus(tx, draft, lang);
    const row = current?.[field];
    if (!row || (input.fingerprint && (input.fingerprint.sourceHash !== row.sourceHash || input.fingerprint.termsHash !== row.termsHash ||
      input.generation !== row.generation))) return { error: "invalid_field" } as const;
    const report = reports.find(item => item.field === field);
    if (intent !== "report") {
      if (!report || report.id !== input.reportId || report.state === "withdrawn") return { error: "invalid_field" } as const;
      if (intent === "withdraw" && report.state !== "open") return { error: "invalid_field" } as const;
      await tx.update(draftTranslationReports).set(intent === "withdraw" ? { state: "withdrawn", excerpt: "", note: "" } : {
        excerpt, note,
        ...(report.state === "resolved" && report.previous && { previous: { ...report.previous, reportExcerpt: excerpt, reportNote: note } }),
      }).where(eq(draftTranslationReports.id, report.id));
      return { id: report.id };
    }
    if (report) {
      if (report.state === "resolved" || report.state === "withdrawn") {
        await tx.update(draftTranslationReports).set({ state: "open", failed: false, excerpt, note, createdAt: now })
          .where(eq(draftTranslationReports.id, report.id));
      }
      return { id: report.id };
    }
    const retry = isRetryConfigured(opts) && budgetAllows(await getBudgetState(tx, now, opts.env), "retry") &&
      await withinRetryCaps(tx, authorId, now, currentRetryCaps(opts.env));
    const [created] = await tx.insert(draftTranslationReports).values({
      draftId, lang, field, generation: row.generation, ...draftTranslationFingerprint(draft, lang, opts.env),
      state: retry ? "pending" : "open", failed: false, excerpt, note, createdAt: now, retryUsedAt: retry ? now : null,
    }).returning({ id: draftTranslationReports.id });
    if (retry) {
      const queued = await enqueue(tx, DRAFT_RETRY_JOB, { draftId, reportId: created.id }, { maxAttempts: 1, runAt: now });
      await tx.update(draftTranslationReports).set({ retryJobId: queued.id }).where(eq(draftTranslationReports.id, created.id));
      await tx.insert(draftTranslationRetryUses).values({ reportId: created.id, reporterId: authorId, createdAt: now });
    }
    return { id: created.id };
  });
}

// Convert only the reports on the exact language and fingerprint being carried.
// The public slot replaces the private accounting row atomically.
export async function carryDraftTranslationReports(tx: Tx, draft: TranslationDraft, entryId: number, rows: DraftTranslationRow[], reports: DraftTranslationReport[]) {
  if (!reports.length) return;
  for (const report of reports) {
    const row = rows.find(candidate => candidate.field === report.field);
    if (!row) continue;
    const base = { entryId, sourceLang: draft.lang, lang: report.lang, field: report.field, reporterId: draft.authorId, sourceHash: row.sourceHash };
    const before = report.previous;
    const correctedAt = before && before.generation === row.generation ? report.resolvedAt : null;
    if (before && correctedAt) {
      await tx.insert(translationRevisions).values({
        ...base, mentionRevision: 0, kind: "primary", text: before.text, engine: before.engine, model: before.model,
        promptVersion: before.promptVersion, glossaryVersion: before.glossaryVersion, flags: before.flags, fallback: before.fallback,
        createdAt: new Date(before.updatedAt), replacedAt: correctedAt, reason: "report_retry",
      });
    }
    const open = report.state === "open";
    const previouslyCorrected = before !== null && report.resolvedAt !== null;
    const spent = report.retryUsedAt;
    if (spent) {
      const resolved = previouslyCorrected || !open;
      await tx.insert(translationReports).values({
        ...base, route: resolved ? "retry" : "moderator", retrySlot: true, createdAt: spent,
        status: resolved ? "resolved" : "open",
        resolvedAt: resolved ? report.resolvedAt ?? report.createdAt : null,
        correctedAt,
        outcome: correctedAt ? "machine_retranslated" : null,
        excerpt: correctedAt && before ? before.reportExcerpt : !resolved ? report.excerpt : "",
        note: correctedAt && before ? before.reportNote : !resolved ? report.note : "",
      });
      await tx.delete(draftTranslationRetryUses).where(eq(draftTranslationRetryUses.reportId, report.id));
    }
    if (open && (!spent || previouslyCorrected)) {
      await tx.insert(translationReports).values({ ...base, excerpt: report.excerpt, note: report.note, route: "moderator", createdAt: report.createdAt });
    }
  }
}
