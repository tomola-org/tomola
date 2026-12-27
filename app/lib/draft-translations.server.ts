import { carryDraftTranslationReports, hasPendingDraftReport, loadDraftTranslationReports, type DraftTranslationReport } from "./draft-translation-reports.server";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { changeAuthoredTerm, type TermChange } from "./authored-translation-terms.server";
import { bodyWithinLimits } from "./body-length";
import type { Db, Tx } from "./db/client.server";
import { drafts, draftTranslations, jobs, rateLimits, translations } from "./db/schema";
import { isUsablePrimary } from "./display";
import { enabledTargetLangs, isEnabledLang } from "./enabled-langs.server";
import type { Lang, SourceLang } from "./languages";
import { resolveEngines, type LlmOptions } from "./llm/index.server";
import { translationEstimate } from "./llm/metering.server";
import { MAX_MIXED_SCRIPT_NOTE, mixedScriptTarget } from "./llm/mixed-script";
import { prepareTranslationLinks } from "./llm/translate.server";
import type { TranslationRequest } from "./llm/types";
import { getBudgetStatus, getMonthlyCostMicro, fitsNormalTranslationBudget } from "./llm/usage.server";
import { contextualTitleRequest, postTranslationField, postTranslationMaterial } from "./post-translation-request.server";
import { hitMemberLimit, hitRateLimit } from "./rate-limit.server";
import { parseResponsePost } from "./response-post.server";
import { sourceHash } from "./source-hash.server";
import { authoredTermsFor, postTerminologyBodies } from "./translation-terms.server";
import { titleOrNull } from "./text";
import { enqueue } from "./jobs/queue.server";

export const DRAFT_TRANSLATE_JOB = "translate_draft";
export const DRAFT_TRANSLATION_LIMITS = [{ limit: 5, windowSeconds: 3600 }, { limit: 15, windowSeconds: 86400 }] as const;
const draftTranslationRateKey = (authorId: string, windowSeconds: number) => `member:draft-translation:${windowSeconds}:${authorId}`;
export const DRAFT_TRANSLATION_BUDGET_ERROR = "Draft translation budget unavailable";
export type DraftTranslationRow = typeof draftTranslations.$inferSelect;
export type TranslationDraft = typeof drafts.$inferSelect;
type DraftSource = Pick<TranslationDraft, "kind" | "lang" | "title" | "body" | "translationTerms">;
type Fingerprint = Pick<DraftTranslationRow, "sourceHash" | "termsHash">;

export const topicDraftForTranslation = (draftId: number, authorId?: string) => and(
  eq(drafts.id, draftId), eq(drafts.kind, "topic"), authorId === undefined ? undefined : eq(drafts.authorId, authorId),
);

export function draftTranslationSource(draft: TranslationDraft) {
  // Draft identities are independent of entry identities.
  return { ...draft, id: 0, title: titleOrNull(draft.title), lang: draft.lang as SourceLang };
}

function termsHash(draft: DraftSource, lang: Lang, env?: LlmOptions["env"]) {
  const lines = authoredTermsFor(draft, lang, env).lines;
  return sourceHash(null, JSON.stringify(lines));
}

export function draftTranslationFingerprint(draft: DraftSource, lang: Lang, env?: LlmOptions["env"]): Fingerprint {
  return { sourceHash: sourceHash(draft.title, draft.body, draft.lang), termsHash: termsHash(draft, lang, env) };
}

export function draftTranslationTarget(draft: Pick<DraftSource, "lang">, value: unknown, env?: LlmOptions["env"]): Lang | null {
  return typeof value === "string" && isEnabledLang(value, env) && draft.lang !== value ? value : null;
}

const dedupeKey = (id: number, lang: Lang, fingerprint: Fingerprint) =>
  `draft-translation:${id}:${lang}:${fingerprint.sourceHash}:${fingerprint.termsHash}`;

function matchingJob(id: number, lang: Lang, fingerprint: Fingerprint) {
  return and(eq(jobs.kind, DRAFT_TRANSLATE_JOB), eq(jobs.dedupeKey, dedupeKey(id, lang, fingerprint)));
}

const translationFor = (id: number, lang: Lang) => and(eq(draftTranslations.draftId, id), eq(draftTranslations.lang, lang));

const statusFields = {
  field: draftTranslations.field, generation: draftTranslations.generation, flags: draftTranslations.flags,
  sourceHash: draftTranslations.sourceHash, termsHash: draftTranslations.termsHash,
};
type StatusRow = Pick<DraftTranslationRow, keyof typeof statusFields>;
type JobState = Pick<typeof jobs.$inferSelect, "status" | "lastError">;
const jobPending = (job?: JobState) => job?.status === "queued" || job?.status === "running";

async function latestDraftJobs(db: Db, keys: string[]) {
  const rows = await db.selectDistinctOn([jobs.dedupeKey], { key: jobs.dedupeKey, status: jobs.status, lastError: jobs.lastError })
    .from(jobs).where(and(eq(jobs.kind, DRAFT_TRANSLATE_JOB), inArray(jobs.dedupeKey, keys))).orderBy(jobs.dedupeKey, desc(jobs.id));
  return new Map(rows.map(row => [row.key, row]));
}

function usablePair<T extends StatusRow>(rows: T[], titled: boolean) {
  const body = rows.find(row => row.field === "body");
  if (!body || !isUsablePrimary(body, body.sourceHash)) return null;
  const title = rows.find(row => row.field === "title" && row.generation === body.generation);
  if (titled && (!title || !isUsablePrimary(title, body.sourceHash))) return null;
  return { body, title: titled ? title ?? null : null };
}

function currentPair<T extends StatusRow>(rows: T[], fingerprint: Fingerprint, titled: boolean) {
  return usablePair(rows.filter(row => row.sourceHash === fingerprint.sourceHash && row.termsHash === fingerprint.termsHash), titled);
}

function translationState<T extends StatusRow>(rows: T[], fingerprint: Fingerprint, titled: boolean, job?: JobState) {
  const current = currentPair(rows, fingerprint, titled);
  const older = !current ? usablePair(rows, rows.some(row => row.field === "title")) : null;
  const failure = job?.status === "failed";
  const budget = failure && job.lastError?.includes(DRAFT_TRANSLATION_BUDGET_ERROR);
  const state = jobPending(job) ? "pending" : current ? "current" : budget ? "budget" : failure ? "failed" : older ? "older" : "missing";
  return { state, current, older } as const;
}

function canCarry(status: ReturnType<typeof translationState<DraftTranslationRow>>, reports: DraftTranslationReport[], responseTo: number | null) {
  return status.state === "current" && !!status.current && !reports.some(report => report.state === "pending")
    && status.current.body.responseTo === responseTo && (!status.current.title || status.current.title.responseTo === responseTo);
}

export async function draftTranslationStatus(db: Db, draft: TranslationDraft, lang: Lang) {
  const fingerprint = draftTranslationFingerprint(draft, lang);
  const key = dedupeKey(draft.id, lang, fingerprint);
  const latest = await latestDraftJobs(db, [key]);
  const rows = await db.select().from(draftTranslations).where(translationFor(draft.id, lang));
  const reports = await loadDraftTranslationReports(db, draft.id, [{ lang, ...fingerprint }]);
  const status = translationState(rows, fingerprint, !!titleOrNull(draft.title), latest.get(key));
  return { ...status, reports, canCarry: canCarry(status, reports, parseResponsePost(draft.body)?.topicId ?? null) };
}

export async function draftTranslationProgress(db: Db, id: number, authorId: string, target: unknown) {
  // Only the original and its terms are needed to identify the current translation.
  const [draft] = await db.select({ kind: drafts.kind, lang: drafts.lang, title: drafts.title, body: drafts.body, translationTerms: drafts.translationTerms })
    .from(drafts).where(topicDraftForTranslation(id, authorId));
  const lang = draft && draftTranslationTarget(draft, target);
  if (!draft || !lang) return null;
  const fingerprint = draftTranslationFingerprint(draft, lang);
  const key = dedupeKey(id, lang, fingerprint);
  const latest = await latestDraftJobs(db, [key]);
  const job = latest.get(key);
  if (jobPending(job) || await hasPendingDraftReport(db, id, lang, fingerprint)) return "pending";
  const rows = await db.select(statusFields).from(draftTranslations).where(translationFor(id, lang));
  return translationState(rows, fingerprint, !!titleOrNull(draft.title), job).state;
}

export async function estimateDraftTranslation(db: Db, draft: TranslationDraft, lang: Lang, opts: LlmOptions) {
  const entry = draftTranslationSource(draft);
  const material = await postTranslationMaterial(db, entry, lang);
  const { primary } = opts.engines ?? resolveEngines(opts.env);
  const body = await postTranslationField(db, entry, lang, "body", entry.body, material);
  const estimate = (req: TranslationRequest) => translationEstimate(primary.id, primary.model, { ...req, postTranslation: true }, opts.env);
  const input = { ...body.request, text: body.response?.body ?? body.request.text };
  const eligible = mixedScriptTarget(input.from, input.to);
  const request = eligible ? (await prepareTranslationLinks(input, input.protectedContext)).request : input;
  const bodyEstimate = estimate(request) + (eligible ? estimate({ ...request, retryNote: MAX_MIXED_SCRIPT_NOTE }) : 0);
  const title = entry.title;
  if (!title) return { material, engine: primary, estimateMicro: bodyEstimate };
  const titleField = await postTranslationField(db, entry, lang, "title", title, material, {
    titleRequest: () => contextualTitleRequest(entry, title, material.terms),
  });
  return { material, engine: primary, estimateMicro: bodyEstimate + estimate(titleField.request) };
}

class DraftTranslationRateLimit extends Error {
  constructor(readonly resetAt: Date) { super("Draft translation rate limit"); }
}

export async function draftTranslationResetAt(db: Db, authorId: string, now = new Date()) {
  const rules = new Map(DRAFT_TRANSLATION_LIMITS.map(rule => [draftTranslationRateKey(authorId, rule.windowSeconds), rule.limit]));
  const rows = await db.select({ key: rateLimits.key, count: rateLimits.count, expiresAt: rateLimits.expiresAt }).from(rateLimits)
    .where(and(inArray(rateLimits.key, [...rules.keys()]), gt(rateLimits.expiresAt, now)))
    .orderBy(desc(rateLimits.expiresAt));
  const exhausted = rows.find(row => row.count >= rules.get(row.key)!);
  return exhausted?.expiresAt.toISOString();
}

export async function requestDraftTranslation(db: Db, authorId: string, id: number, target: unknown, opts: LlmOptions = {}) {
  try {
    return await db.transaction(async tx => {
      const [draft] = await tx.select().from(drafts).where(topicDraftForTranslation(id, authorId)).for("update");
      if (!draft) return { status: "not_found" } as const;
      const lang = draftTranslationTarget(draft, target, opts.env);
      if (!lang) return { status: "invalid_language" } as const;
      const fingerprint = draftTranslationFingerprint(draft, lang, opts.env);
      const rows = await tx.select(statusFields).from(draftTranslations).where(translationFor(id, lang));
      if (currentPair(rows, fingerprint, !!titleOrNull(draft.title))) return { status: "ready" } as const;
      const [pending] = await tx.select({ id: jobs.id }).from(jobs).where(and(
        matchingJob(id, lang, fingerprint), inArray(jobs.status, ["queued", "running"]),
      ));
      if (pending) return { status: "queued" } as const;
      if (!draft.body.trim() || !bodyWithinLimits(draft.body, "topic")) return { status: "invalid_body" } as const;
      const now = opts.now ?? new Date();
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`draft-translation:${authorId}`}, 0))`);
      const budget = await getBudgetStatus(tx, now, opts.env);
      if (budget.state !== "normal") return { status: "budget" } as const;
      const { estimateMicro } = await estimateDraftTranslation(tx, draft, lang, opts);
      if (!fitsNormalTranslationBudget(await getMonthlyCostMicro(tx, now), estimateMicro, budget.budgetMicro)) {
        return { status: "budget" } as const;
      }
      const rates = [];
      for (const cap of DRAFT_TRANSLATION_LIMITS) {
        rates.push(await hitRateLimit(tx, { key: draftTranslationRateKey(authorId, cap.windowSeconds), ...cap, now }));
      }
      const resetAt = rates.filter(rate => !rate.allowed).reduce((latest, rate) => Math.max(latest, rate.resetAt.getTime()), 0);
      if (resetAt) throw new DraftTranslationRateLimit(new Date(resetAt));
      await enqueue(tx, DRAFT_TRANSLATE_JOB, { draftId: id, lang, ...fingerprint }, { dedupeKey: dedupeKey(id, lang, fingerprint), maxAttempts: 1, runAt: now });
      return { status: "queued" } as const;
    });
  } catch (error) {
    if (error instanceof DraftTranslationRateLimit) return { status: "limited", resetAt: error.resetAt.toISOString() } as const;
    throw error;
  }
}

export async function updateDraftTranslationTerm(db: Db, authorId: string, id: number, target: unknown,
  input: TermChange, opts: { env?: LlmOptions["env"]; now?: Date } = {}) {
  return db.transaction(async tx => {
    const [draft] = await tx.select().from(drafts).where(topicDraftForTranslation(id, authorId)).for("update");
    if (!draft) return { status: "not_found" } as const;
    const lang = draftTranslationTarget(draft, target, opts.env);
    if (!lang) return { status: "not_found" } as const;
    const rate = await hitMemberLimit(tx, "draft-translation-terms", authorId, opts.now);
    if (!rate.allowed) return { status: "limited", resetAt: rate.resetAt.toISOString() } as const;
    const result = changeAuthoredTerm(draft, lang, postTerminologyBodies(draft).body, input, opts.env);
    if ("error" in result) return { status: result.error } as const;
    if (JSON.stringify(draft.translationTerms ?? []) !== JSON.stringify(result.terms)) {
      await tx.update(drafts).set({ translationTerms: result.terms.length ? result.terms : null,
        version: sql`${drafts.version} + 1`, updatedAt: opts.now ?? new Date() }).where(eq(drafts.id, id));
    }
    return { status: "saved" } as const;
  });
}

export async function saveDraftTranslation(db: Db, draft: TranslationDraft, rows: DraftTranslationRow[]) {
  await db.transaction(async tx => {
    const [locked] = await tx.select({ id: drafts.id }).from(drafts)
      .where(topicDraftForTranslation(draft.id, draft.authorId)).for("update");
    if (!locked) return;
    const saved = await tx.select().from(draftTranslations).where(and(eq(draftTranslations.draftId, draft.id), eq(draftTranslations.lang, rows[0].lang)));
    if (saved.some(row => row.generation >= rows[0].generation)) return;
    await tx.delete(draftTranslations).where(and(eq(draftTranslations.draftId, draft.id), eq(draftTranslations.lang, rows[0].lang)));
    await tx.insert(draftTranslations).values(rows);
  });
}

// Publication has already locked the draft and the new entry is not yet visible.
export async function carryDraftTranslations(tx: Tx, draft: TranslationDraft, entry: { id: number; title: string | null; body: string; lang: string; sourceHash: string }): Promise<Lang[]> {
  if (sourceHash(draft.title, draft.body, draft.lang) !== entry.sourceHash) return [];
  const enabled = enabledTargetLangs(entry.lang);
  const saved = await tx.select().from(draftTranslations)
    .where(and(eq(draftTranslations.draftId, draft.id), inArray(draftTranslations.lang, enabled)));
  if (!saved.length) return [];
  const responseTo = parseResponsePost(draft.body)?.topicId ?? null;
  if (responseTo !== (parseResponsePost(entry.body)?.topicId ?? null)) return [];
  const targets = enabled.filter(lang => saved.some(row => row.lang === lang)).map(lang => ({
    lang, sourceHash: entry.sourceHash, termsHash: termsHash(draft, lang),
  }));
  const latest = await latestDraftJobs(tx, targets.map(target => dedupeKey(draft.id, target.lang, target)));
  const allReports = await loadDraftTranslationReports(tx, draft.id, targets);
  const titled = !!titleOrNull(draft.title);
  const carried: Lang[] = [];
  for (const target of targets) {
    const { lang } = target;
    const status = translationState(saved.filter(row => row.lang === lang), target, titled, latest.get(dedupeKey(draft.id, lang, target)));
    const reports = allReports.filter(report => report.lang === lang);
    if (!status.current || !canCarry(status, reports, responseTo)) continue;
    const { body, title } = status.current;
    const rows = title ? [body, title] : [body];
    await tx.insert(translations).values(rows.map(row => ({
      entryId: entry.id, field: row.field, lang, kind: "primary", text: row.text, sourceHash: row.sourceHash,
      mentionRevision: 0, engine: row.engine, model: row.model, promptVersion: row.promptVersion,
      glossaryVersion: row.glossaryVersion, flags: row.flags, fallback: row.fallback,
      createdAt: new Date(reports.find(report => report.field === row.field)?.previous?.updatedAt ?? row.updatedAt), updatedAt: row.updatedAt,
    })));
    await carryDraftTranslationReports(tx, draft, entry.id, rows, reports);
    carried.push(lang);
  }
  return carried;
}
