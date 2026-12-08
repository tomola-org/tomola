import { and, eq } from "drizzle-orm";
import { drafts, draftTranslationReports, draftTranslations } from "~/lib/db/schema";
import type { Db } from "~/lib/db/client.server";
import { draftTranslationPreviewEnabled } from "~/lib/draft-translation-config.server";
import { DRAFT_RETRY_JOB, draftReportFingerprint } from "~/lib/draft-translation-reports.server";
import { draftTranslationFingerprint, draftTranslationSource, draftTranslationStatus, draftTranslationTarget, topicDraftForTranslation } from "~/lib/draft-translations.server";
import { FLAG_RETRIED_AFTER_REPORT } from "~/lib/llm/flags";
import { BudgetPausedError, isRetryConfigured, jobLlmOptions, type LlmOptions, type TranslationOutcome } from "~/lib/llm/index.server";
import { tryRenderTranslationHtml } from "~/lib/entries.server";
import { contextualTitleRequest, postTranslationField, postTranslationMaterial } from "~/lib/post-translation-request.server";
import { isUsableReportRetry, reportedTranslationUnchanged, translateReportedField } from "~/lib/post-translation-retry.server";
import { localizeResponseBodies } from "~/lib/response-line.server";
import { defineJobHandlers, type TypedJobHandler } from "./queue.server";
import { withPaidTranslationCalls } from "./paid-translation.server";

export function createDraftTranslationReportHandlers(override?: LlmOptions) {
  const retranslate: TypedJobHandler<typeof DRAFT_RETRY_JOB> = async (job, ctx) => {
    const opts = { ...jobLlmOptions(ctx, override), signal: ctx.signal };
    if (!draftTranslationPreviewEnabled(opts.env)) return;
    const { db } = ctx;
    const { draftId, reportId } = job.payload;
    const [draft] = await db.select().from(drafts).where(topicDraftForTranslation(draftId));
    if (!draft) return;
    const [report] = await db.select().from(draftTranslationReports)
      .where(and(eq(draftTranslationReports.draftId, draftId), eq(draftTranslationReports.id, reportId)));
    if (report?.state !== "pending") return;
    const lang = draftTranslationTarget(draft, report.lang, opts.env);
    const finish = (tx: Db, failed: boolean) => tx.update(draftTranslationReports).set({ state: "open", failed })
      .where(and(eq(draftTranslationReports.id, reportId), eq(draftTranslationReports.state, "pending")));
    const updateUnderLock = (failed: boolean) => db.transaction(async tx => {
      if ((await tx.select({ id: drafts.id }).from(drafts).where(topicDraftForTranslation(draftId)).for("update")).length) await finish(tx, failed);
    });
    if (!lang || !isRetryConfigured(opts)) return updateUnderLock(false);
    const fingerprint = draftTranslationFingerprint(draft, lang, opts.env);
    if (fingerprint.sourceHash !== report.sourceHash || fingerprint.termsHash !== report.termsHash) return updateUnderLock(false);
    const status = await draftTranslationStatus(db, draft, lang);
    const previous = status.current?.[report.field];
    if (!previous || previous.generation !== report.generation) return updateUnderLock(false);
    const entry = draftTranslationSource(draft);
    const text = report.field === "title" ? entry.title : entry.body;
    if (!text) return updateUnderLock(false);
    let out: TranslationOutcome;
    let glossaryVersion: string | null;
    try {
      const material = await postTranslationMaterial(db, entry, lang);
      const field = await postTranslationField(db, entry, lang, report.field, text, material, {
        ...(report.field === "title" ? { titleRequest: () => contextualTitleRequest(entry, text, material.terms, { ...status.current!.body, kind: "primary" }) } : {}),
      });
      glossaryVersion = field.glossaryVersion;
      out = await withPaidTranslationCalls({}, async () => {}, () => translateReportedField(db, field.request, field.response, opts));
      if (!isUsableReportRetry(out.flags)) return updateUnderLock(true);
      if (report.field === "body" && field.source && await tryRenderTranslationHtml("topic", draftId, lang, out.text, field.source.targets, true) === null) {
        return updateUnderLock(true);
      }
    } catch (error) {
      ctx.signal?.throwIfAborted();
      return updateUnderLock(!(error instanceof BudgetPausedError));
    }
    await db.transaction(async tx => {
      const [locked] = await tx.select().from(drafts).where(topicDraftForTranslation(draftId)).for("update");
      if (!locked) return;
      const current = draftTranslationFingerprint(locked, lang, opts.env);
      if (current.sourceHash !== fingerprint.sourceHash || current.termsHash !== fingerprint.termsHash || !draftTranslationTarget(locked, lang, opts.env)) {
        await finish(tx, false);
        return;
      }
      const [active] = await tx.select().from(draftTranslationReports)
        .where(and(draftReportFingerprint(draftId, lang, fingerprint), eq(draftTranslationReports.id, reportId)));
      if (!active || active.state !== "pending") return;
      const target = and(eq(draftTranslations.draftId, draftId), eq(draftTranslations.lang, lang), eq(draftTranslations.field, report.field),
        eq(draftTranslations.generation, previous.generation), eq(draftTranslations.sourceHash, fingerprint.sourceHash),
        eq(draftTranslations.termsHash, fingerprint.termsHash), eq(draftTranslations.text, previous.text));
      if (!(await tx.select({ field: draftTranslations.field }).from(draftTranslations).where(target)).length) {
        await finish(tx, false);
        return;
      }
      const [before, after] = await localizeResponseBodies(tx,
        [previous.text, out.text].map(text => ({ entryId: 0, field: report.field, kind: "primary", lang, text })), [entry]);
      if (reportedTranslationUnchanged(before.text, after.text, active.excerpt)) {
        await finish(tx, true);
        return;
      }
      const now = ctx.clock?.() ?? ctx.now;
      await tx.update(draftTranslations).set({
        text: out.text, engine: out.engine, model: out.model, promptVersion: out.promptVersion, glossaryVersion,
        flags: [...out.flags, FLAG_RETRIED_AFTER_REPORT], fallback: false, updatedAt: now,
      }).where(target);
      await tx.update(draftTranslationReports).set({
        state: "resolved", resolvedAt: now, previous: { ...previous, updatedAt: previous.updatedAt.toISOString(), reportExcerpt: active.excerpt, reportNote: active.note },
      }).where(eq(draftTranslationReports.id, reportId));
    });
  };
  return defineJobHandlers({ [DRAFT_RETRY_JOB]: retranslate });
}
