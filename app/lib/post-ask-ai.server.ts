import { publicTopicPlace } from "./visibility.server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { entries, profiles, villages } from "./db/schema";
import { villageSlug, previewVillageForTopic } from "./villages.server";
import { z } from "zod";
import type { Db } from "./db/client.server";
import { AI_QUESTION_LIMITS, type AiQuestionError, type AiQuestionResponse, type AiQuestionTarget } from "./ai-questions";
import { privateQuestionMaterials, privateSourcesCurrent, readableQuestionPost, questionVillage } from "./ai-question-materials.server";
import { questionPrompt, questionText, resolveQuestionCompleter, verificationRetryNote, verifyQuestionAnswer, verifyQuestionAnswerResult } from "./ai-question-answer.server";
import { questionResponseSchema, saveQuestionReport, signQuestionResponse, verifyQuestionReceipt } from "./ai-question-reports.server";
import { countQuestionEvent, hitQuestionIpLimit, hitQuestionMemberLimit, markQuestionDraft } from "./ai-question-usage.server";
import { meteredEngine } from "./llm/metering.server";
import { BudgetPausedError } from "./llm/errors.server";
import { budgetResumeAt } from "./llm/usage.server";
import type { LlmEnv } from "./llm/types";
import type { JsonCompleter } from "./llm/completion.server";
import type { Lang } from "./languages";
import { createDraft } from "./drafts.server";
import { DRAFT_RATE_LIMIT, hitMemberLimit, hitRateLimit, rateLimitHeaders } from "./rate-limit.server";
import { postAskAiEnabled } from "./ai-question-config.server";

export const questionJson = (body: unknown, status = 200, headers?: HeadersInit) => {
  const out = new Headers(headers);
  out.set("Cache-Control", "private, no-store");
  out.set("X-Robots-Tag", "noindex");
  return Response.json(body, { status, headers: out });
};
const fail = (error: AiQuestionError, status: number, headers?: HeadersInit) => questionJson({ error }, status, headers);
const question = questionText(AI_QUESTION_LIMITS.questionChars);
const workshopText = questionText(AI_QUESTION_LIMITS.workshopChars);
const historySchema = z.array(z.object({ question: workshopText, answer: questionResponseSchema }).strict()).max(3);
const requestSchema = z.discriminatedUnion("intent", [
  z.object({ intent: z.literal("ask"), question: workshopText, history: historySchema.optional(), workshop: z.boolean().optional() }).strict(),
  z.object({ intent: z.literal("draft"), question, response: questionResponseSchema, destination: z.object({ kind: z.enum(["topic", "reply"]), threadId: z.number().int().optional(), village: z.string().optional(), label: z.string(), prefix: z.string() }).strict().optional() }).strict(),
  z.object({ intent: z.literal("report"), question: workshopText, response: questionResponseSchema, consent: z.literal(true) }).strict(),
]);

async function readInput(request: Request): Promise<z.infer<typeof requestSchema> | null> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" || !request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > AI_QUESTION_LIMITS.requestBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const parsed = requestSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
    return parsed.success ? parsed.data : null;
  } catch { return null;
  } finally { reader.releaseLock(); }
}

export async function askPostQuestion(db: Db, input: {
  userId: string; topicId?: number; villageId?: string; history?: z.infer<typeof historySchema>; workshop?: boolean; language: Lang; question: string; request: Request;
  env?: LlmEnv; now?: Date; completer?: JsonCompleter;
}): Promise<{ ok: true; response: AiQuestionResponse; destination?: Awaited<ReturnType<typeof questionDraftDestination>> } | { ok: false; response: Response }> {
  const env = input.env ?? process.env;
  const clock = () => input.now ?? new Date();
  const now = clock();
  if (!postAskAiEnabled(env)) return { ok: false, response: fail("not_found", 404) };
  const parsedQuestion = (input.workshop ? workshopText : question).safeParse(input.question);
  if (!parsedQuestion.success) return { ok: false, response: fail("invalid", 400) };
  input = { ...input, question: parsedQuestion.data };
  const ip = await hitQuestionIpLimit(db, input.request, env, now);
  if (ip && !ip.allowed) return { ok: false, response: fail("ip_limit", 429, rateLimitHeaders(ip)) };
  const target: AiQuestionTarget = input.topicId !== undefined ? { kind: "post", id: input.topicId } : { kind: "village", id: input.villageId! };
  if (!await questionTargetAllowed(db, input.userId, target, !!input.workshop)) return { ok: false, response: fail("not_found", 404) };
  const member = await hitQuestionMemberLimit(db, input.userId, env, now);
  if (!member.allowed) return { ok: false, response: fail("daily_limit", 429, rateLimitHeaders(member)) };
  try {
    const materials = await privateQuestionMaterials(db, target, input.language, input.question, { env, now, clock, signal: input.request.signal, workshop: input.workshop });
    if (!materials) return { ok: false, response: fail("not_found", 404) };
    if (!await privateSourcesCurrent(db, target, materials, input.language, undefined, input.workshop)) return { ok: false, response: fail("unverified", 502) };
    const history = (input.history ?? []).slice(-3).filter(turn => verifyQuestionReceipt(input.userId, target, turn.question, turn.answer, now)).map(turn => ({ question: turn.question, answer: turn.answer.answer }));
    const completer = input.completer ?? resolveQuestionCompleter(env);
    const prompt = { ...questionPrompt(materials, input.question, input.language, history, input.workshop), signal: input.request.signal };
    const metered = meteredEngine(db, { purpose: "ask", now, clock, env });
    const { result } = await metered.complete(completer, prompt, async () => {
      await countQuestionEvent(db, "ask", "asked", clock());
    });
    const verification = { workshop: input.workshop };
    const verify = (raw: string) => {
      const verified = verifyQuestionAnswerResult(raw, materials, verification);
      if (verified.ok) return verified;
      if (verified.reason === "readings_count" || verified.reason === "citations_count") {
        const bounded = verifyQuestionAnswer(raw, materials, verification);
        if (bounded) return { ok: true as const, answer: bounded };
      }
      return verified;
    };
    let verified = verify(result.text);
    if (!verified.ok) {
      console.warn("Private question verification failed", { reason: verified.reason, counts: verified.counts, attempt: 1 });
      if (await questionTargetAllowed(db, input.userId, target, !!input.workshop) && await privateSourcesCurrent(db, target, materials, input.language, undefined, input.workshop)) {
        const retryPrompt = { ...prompt, system: prompt.system + "\n" + verificationRetryNote(verified.reason) + "\nReturn a corrected answer in the exact required JSON shape using only the supplied materials. This is the only retry." };
        const retry = await metered.complete(completer, retryPrompt);
        verified = verify(retry.result.text);
        if (!verified.ok) console.warn("Private question verification failed", { reason: verified.reason, counts: verified.counts, attempt: 2 });
      }
    }
    const answer = verified.ok ? verified.answer : null;
    const destination = answer && target.kind === "village" && !input.workshop ? await questionDraftDestination(db, input.userId, target, { answer }) : undefined;
    const citationsUnchanged = answer && await questionTargetAllowed(db, input.userId, target, !!input.workshop) && await privateSourcesCurrent(db, target, materials, input.language, answer, input.workshop);
    if (!citationsUnchanged) {
      await countQuestionEvent(db, "ask", "verification_failed", clock());
      return { ok: false, response: fail("unverified", 502) };
    }
    return { ok: true, destination, response: signQuestionResponse(input.userId, target, input.question, {
      answer, ...(input.workshop ? { workshop: true } : {}), scope: materials.scope, language: input.language, engine: completer.engine, model: completer.model,
      expiresAt: Math.floor(clock().getTime() / 1_000) + AI_QUESTION_LIMITS.receiptSeconds,
    }) };
  } catch (error) {
    // Provider and database errors can embed request text. They must not reach
    // the framework error logger, a response, a job payload or a retry queue.
    if (error instanceof BudgetPausedError) return { ok: false, response: fail("budget", 429, { "Retry-After": String(Math.max(1, Math.ceil((budgetResumeAt(now).getTime() - now.getTime()) / 1_000))) }) };
    return { ok: false, response: fail("unavailable", 503) };
  }
}

// Authentication and same-origin checks run in the resource route before this
// function reads any question or opt-in report content.
export async function handlePostQuestion(db: Db, userId: string, topicId: number, language: Lang, request: Request): Promise<Response> {
  return handlePrivateQuestion(db, userId, { kind: "post", id: topicId }, language, request);
}

export async function handlePrivateQuestion(db: Db, userId: string, target: AiQuestionTarget, language: Lang, request: Request): Promise<Response> {
  try {
    if (!postAskAiEnabled()) return fail("not_found", 404);
    const input = await readInput(request);
    if (!input) return fail("invalid", 400);
    if (input.intent === "ask") {
      const result = await askPostQuestion(db, { userId, ...(target.kind === "post" ? { topicId: target.id } : { villageId: target.id }), language, question: input.question, request, history: input.history, workshop: input.workshop });
      return result.ok ? questionJson(target.kind === "post" || input.workshop ? result.response : { ...result.response, destination: result.destination }) : result.response;
    }
    if (!await questionTargetAllowed(db, userId, target, !!input.response.workshop)) return fail("not_found", 404);
    if (!verifyQuestionReceipt(userId, target, input.question, input.response)) return fail("expired", 403);
    if (input.intent === "report") {
      const rate = await hitMemberLimit(db, "report", userId);
      if (!rate.allowed) return fail("ip_limit", 429, rateLimitHeaders(rate));
      const saved = await saveQuestionReport(db, userId, target, input.question, input.response, input.consent);
      return saved ? questionJson({ reported: true }) : fail("expired", 403);
    }
    if (input.response.workshop) return fail("invalid", 400);
    const rate = await hitRateLimit(db, { key: `draft:member:${userId}`, ...DRAFT_RATE_LIMIT });
    if (!rate.allowed) return fail("ip_limit", 429, rateLimitHeaders(rate));
    const draft = await db.transaction(async tx => {
      const destination = await questionDraftDestination(tx, userId, target, input.response);
      if (!destination || input.destination && (input.destination.label !== destination.label || input.destination.prefix !== destination.prefix || input.destination.kind !== destination.kind || input.destination.threadId !== ("threadId" in destination ? destination.threadId : undefined) || input.destination.village !== ("village" in destination ? destination.village : undefined))) return { ok: false as const };
      const { label: _label, prefix, ...fields } = destination;
      const created = await createDraft(tx, userId, { ...fields, body: prefix + input.question, lang: input.response.language });
      if (created.ok) await markQuestionDraft(tx, created.id, "ask");
      return created;
    });
    return draft.ok ? questionJson({ draftUrl: `/drafts/${draft.id}` }) : fail("unavailable", 400);
  } catch {
    return fail("unavailable", 503);
  }
}

export async function questionDraftDestination(db: Db, userId: string, target: AiQuestionTarget, response: Pick<AiQuestionResponse, "answer">) {
  if (target.kind === "post") return { kind: "reply" as const, threadId: target.id, prefix: "", label: `/t/${target.id}` };
  const village = await questionVillage(db, target.id);
  if (!village) return null;
  const slug = await villageSlug(db, village.id);
  if (!slug) return null;
  if (await previewVillageForTopic(db, userId, slug)) return { kind: "topic" as const, village: slug, prefix: "", label: slug };
  const personal = village.kind === "personal";
  const citedIds = response.answer.citations.flatMap(citation => {
    const id = /^\/t\/(\d+)/.exec(citation.original.href)?.[1];
    return id ? [Number(id)] : [];
  });
  if (personal) {
    const [owner] = await db.select({ intro: profiles.introEntryId }).from(profiles).where(eq(profiles.userId, village.ownerId!));
    if (owner?.intro) citedIds.push(owner.intro);
    const [recent] = await db.select({ id: entries.id }).from(entries).where(and(eq(entries.kind, "topic"), eq(entries.villageId, village.id), eq(entries.authorId, village.ownerId!), isNull(entries.hiddenAt), isNull(entries.deletedAt))).orderBy(desc(entries.createdAt)).limit(1);
    if (recent) citedIds.push(recent.id);
  }
  for (const id of citedIds) {
    const [topic] = await db.select({ title: entries.title, authorId: entries.authorId, villageId: entries.villageId }).from(entries)
      .where(and(eq(entries.id, id), eq(entries.kind, "topic"), isNull(entries.hiddenAt), isNull(entries.deletedAt), publicTopicPlace()));
    if (topic && (personal ? topic.authorId === village.ownerId : topic.villageId === village.id)) return { kind: "reply" as const, threadId: id, prefix: "", label: topic.title ?? `/t/${id}` };
  }
  return { kind: "topic" as const, prefix: personal ? slug + "\n\n" : "", label: "" };
}

async function questionTargetAllowed(db: Db, userId: string, target: AiQuestionTarget, workshop: boolean) {
  if (target.kind === "post") return !!await readableQuestionPost(db, target.id);
  if (await questionVillage(db, target.id)) return true;
  if (!workshop) return false;
  const [village] = await db.select().from(villages).where(eq(villages.id, target.id));
  const slug = village && await villageSlug(db, village.id);
  return !!slug && !!await previewVillageForTopic(db, userId, slug);
}
