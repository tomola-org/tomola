import { carryDraftTranslationReports, loadDraftTranslationReports } from "./draft-translation-reports.server";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { changeAuthoredTerm } from "./authored-translation-terms.server";
import { bodyWithinLimits } from "./body-length";
import type { Db, Tx } from "./db/client.server";
import { drafts, draftTranslations, jobs, rateLimits, translations } from "./db/schema";
import { isUsablePrimary } from "./display";
import { enabledTargetLangs, isEnabledLang } from "./enabled-langs.server";
import type { Lang, SourceLang } from "./languages";
import { resolveEngines, type LlmOptions } from "./llm/index.server";
import { translationEstimate } from "./llm/metering.server";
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

export const topicDraftForTranslation = (draftId: number, authorId?: string) => and(
  eq(drafts.id, draftId), eq(drafts.kind, "topic"), authorId === undefined ? undefined : eq(drafts.authorId, authorId),
);

export function draftTranslationSource(draft: TranslationDraft) {
  // Draft identities are independent of entry identities.
  return { ...draft, id: 0, title: titleOrNull(draft.title), lang: draft.lang as SourceLang };
}

export function draftTranslationFingerprint(draft: TranslationDraft, lang: Lang, env?: LlmOptions["env"]) {
  const lines = authoredTermsFor(draft, lang, env).lines;
  return { sourceHash: sourceHash(draft.title, draft.body, draft.lang), termsHash: sourceHash(null, JSON.stringify(lines)) };
}

export function draftTranslationTarget(draft: TranslationDraft, value: unknown, env?: LlmOptions["env"]): Lang | null {
  return typeof value === "string" && isEnabledLang(value, env) && draft.lang !== value ? value : null;
}

const responseTarget = (draft: TranslationDraft) => parseResponsePost(draft.body)?.topicId ?? null;
const dedupeKey = (id: number, lang: Lang, fingerprint: ReturnType<typeof draftTranslationFingerprint>) =>
  `draft-translation:${id}:${lang}:${fingerprint.sourceHash}:${fingerprint.termsHash}`;

function matchingJob(id: number, lang: Lang, fingerprint: ReturnType<typeof draftTranslationFingerprint>) {
  return and(eq(jobs.kind, DRAFT_TRANSLATE_JOB), eq(jobs.dedupeKey, dedupeKey(id, lang, fingerprint)));
}

async function rowsFor(db: Db, draftId: number, lang: Lang) {
  return db.select().from(draftTranslations).where(and(eq(draftTranslations.draftId, draftId), eq(draftTranslations.lang, lang)));
}

function usablePair(rows: DraftTranslationRow[], titled: boolean) {
  const body = rows.find(row => row.field === "body");
  if (!body || !isUsablePrimary(body, body.sourceHash)) return null;
  const title = rows.find(row => row.field === "title" && row.generation === body.generation);
  if (titled && (!title || !isUsablePrimary(title, body.sourceHash))) return null;
  return { body, title: titled ? title ?? null : null };
}

function currentPair(draft: TranslationDraft, lang: Lang, rows: DraftTranslationRow[], env?: LlmOptions["env"]) {
  const fingerprint = draftTranslationFingerprint(draft, lang, env);
  return usablePair(rows.filter(row => row.sourceHash === fingerprint.sourceHash && row.termsHash === fingerprint.termsHash), !!titleOrNull(draft.title));
}

export async function draftTranslationStatus(db: Db, draft: TranslationDraft, lang: Lang) {
  const fingerprint = draftTranslationFingerprint(draft, lang);
  const rows = await rowsFor(db, draft.id, lang);
  const [job] = await db.select({ status: jobs.status, lastError: jobs.lastError }).from(jobs)
    .where(matchingJob(draft.id, lang, fingerprint)).orderBy(desc(jobs.id)).limit(1);
  const reports = await loadDraftTranslationReports(db, draft.id, lang, fingerprint);
  const current = currentPair(draft, lang, rows);
  const older = !current ? usablePair(rows, rows.some(row => row.field === "title")) : null;
  const pending = job?.status === "queued" || job?.status === "running";
  const failure = job?.status === "failed";
  const budget = failure && job.lastError?.includes(DRAFT_TRANSLATION_BUDGET_ERROR);
  const state = pending ? "pending" : current ? "current" : budget ? "budget" : failure ? "failed" : older ? "older" : "missing";
  return { state, current, older, reports, canCarry: !!current && !pending && !reports.some(report => report.state === "pending") && current.body.responseTo === responseTarget(draft) && (!current.title || current.title.responseTo === responseTarget(draft)) } as const;
}

export async function estimateDraftTranslation(db: Db, draft: TranslationDraft, lang: Lang, opts: LlmOptions) {
  const entry = draftTranslationSource(draft);
  const material = await postTranslationMaterial(db, entry, lang);
  const { primary } = opts.engines ?? resolveEngines(opts.env);
  const body = await postTranslationField(db, entry, lang, "body", entry.body, material);
  const estimate = (req: typeof body.request) => translationEstimate(primary.id, primary.model, { ...req, postTranslation: true }, opts.env);
  const bodyEstimate = estimate({ ...body.request, text: body.response?.body ?? body.request.text });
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
      if (currentPair(draft, lang, await rowsFor(tx, id, lang), opts.env)) return { status: "ready" } as const;
      const fingerprint = draftTranslationFingerprint(draft, lang, opts.env);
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
  input: { source: string; translation: string | null }, opts: { env?: LlmOptions["env"]; now?: Date } = {}) {
  return db.transaction(async tx => {
    const [draft] = await tx.select().from(drafts).where(topicDraftForTranslation(id, authorId)).for("update");
    if (!draft) return { status: "not_found" } as const;
    const lang = draftTranslationTarget(draft, target, opts.env);
    if (!lang) return { status: "not_found" } as const;
    const rate = await hitMemberLimit(tx, "draft-translation-terms", authorId, opts.now);
    if (!rate.allowed) return { status: "limited", resetAt: rate.resetAt.toISOString() } as const;
    const result = changeAuthoredTerm(draft, lang, postTerminologyBodies(draft).body, input.source, input.translation, opts.env);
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
  const saved = await tx.selectDistinct({ lang: draftTranslations.lang }).from(draftTranslations).where(eq(draftTranslations.draftId, draft.id));
  const carried: Lang[] = [];
  for (const lang of enabledTargetLangs(entry.lang).filter(target => saved.some(row => row.lang === target))) {
    const status = await draftTranslationStatus(tx, draft, lang);
    if (!status.canCarry || !status.current || status.current.body.responseTo !== (parseResponsePost(entry.body)?.topicId ?? null)) continue;
    const { body, title } = status.current;
    const rows = title ? [body, title] : [body];
    await tx.insert(translations).values(rows.map(row => ({
      entryId: entry.id, field: row.field, lang, kind: "primary", text: row.text, sourceHash: row.sourceHash,
      mentionRevision: 0, engine: row.engine, model: row.model, promptVersion: row.promptVersion,
      glossaryVersion: row.glossaryVersion, flags: row.flags, fallback: row.fallback,
      createdAt: new Date(status.reports.find(report => report.field === row.field)?.previous?.updatedAt ?? row.updatedAt), updatedAt: row.updatedAt,
    })));
    await carryDraftTranslationReports(tx, draft, entry.id, rows, status.reports);
    carried.push(lang);
  }
  return carried;
}
