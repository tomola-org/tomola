import { HANDLE_REST, mentionCandidates } from "./mention-syntax";
import { z } from "zod";
import { AI_QUESTION_LIMITS, clipQuestionText, type AiQuestionAnswer, type AiQuestionCitation } from "./ai-questions";
import type { AiQuestionMaterials, AiQuestionSource } from "./ai-question-materials.server";
import { createJsonCompleter, type JsonCompleter } from "./llm/completion.server";
import { modelMatchesProvider, primaryEngineId, primaryModelOf, type EngineDeps } from "./llm/config.server";
import type { NushiSurface } from "./nushi-coverage.server";
import type { LlmEnv } from "./llm/types";

export { questionPrompt } from "./nushi-prompt.server";

// Reject strings that PostgreSQL could not retain if reporting is later chosen.
export const questionText = (max: number) => z.string().trim().min(1).max(max)
  .refine(text => !text.includes("\0") && Buffer.from(text, "utf8").toString("utf8") === text);
export type AnswerVerificationOptions = {
  ignoreCounts?: boolean; ignoreLengths?: boolean; allowReadingUrls?: boolean;
  workshop?: boolean; surface?: NushiSurface; allowView?: boolean;
};
const surfaceOf = (options: AnswerVerificationOptions) => options.surface ?? (options.workshop ? "workshop" : "private");
const answerSchema = (options: AnswerVerificationOptions) => {
  const surface = surfaceOf(options);
  const length = (limit: number) => questionText(options.ignoreLengths ? Number.MAX_SAFE_INTEGER : limit);
  const count = (limit: number) => options.ignoreCounts ? Number.MAX_SAFE_INTEGER : limit;
  const quote = length(AI_QUESTION_LIMITS.quoteChars);
  const citation = z.object({ sourceId: questionText(64), quote, translatedQuote: quote.optional() }).strict();
  return z.object({
    status: z.enum(["answered", "not_confirmed"]),
    askPerson: z.boolean().optional(),
    questions: z.array(length(200)).max(count(surface === "workshop" ? 3 : 1)).optional(),
    readings: z.array(z.object({
      kind: z.enum(["source", "view"]).optional(),
      text: length(AI_QUESTION_LIMITS.readingChars),
      citations: z.array(citation).min(1).max(count(AI_QUESTION_LIMITS.citations)),
    }).strict()).max(count(AI_QUESTION_LIMITS.readings)),
  }).strict();
};
const rawAnswerSchema = answerSchema({});

export function questionModel(env: LlmEnv = process.env): string {
  const model = env.POST_ASK_AI_MODEL?.trim() || primaryModelOf(env);
  if (model.length > 200 || !modelMatchesProvider(primaryEngineId(env), model)) throw new Error("POST_ASK_AI_MODEL must match the translation provider and contain at most 200 characters");
  return model;
}

export function resolveQuestionCompleter(env: LlmEnv = process.env, deps: EngineDeps = {}): JsonCompleter {
  const engine = primaryEngineId(env), model = questionModel(env);
  if (engine !== "fake") return createJsonCompleter(engine, model, env, deps);
  return { engine, model, async complete(req) {
    const input = JSON.parse(req.user) as { materials: AiQuestionSource[] };
    const source = input.materials.find(s => s.kind === "post" && s.field === "body") ?? input.materials[0];
    const text = JSON.stringify(source ? { status: "answered", readings: [{
      text: req.system.includes("(ja)") ? "この箇所を手がかりに読めます。記されていない意図は確かめられません。" : "This passage is available evidence for reading the post. Unstated intentions cannot be confirmed.",
      citations: [{ sourceId: source.id, quote: clipQuestionText(source.original, 120), ...(source.translation ? { translatedQuote: clipQuestionText(source.translation.text, 120) } : source.quoteLanguage ? { translatedQuote: clipQuestionText(source.original, 120) } : {}) }],
    }] } : { status: "not_confirmed", readings: [] });
    return { text: req.system.includes("Include a questions array") ? JSON.stringify({ ...JSON.parse(text), questions: [req.system.includes("(ja)") ? "対象とする時期はいつですか？" : "What time period does your claim cover?"] }) : text, inputTokens: Math.ceil(Buffer.byteLength(req.system + req.user) / 4), outputTokens: Math.ceil(text.length / 4) };
  } };
}

export const normalizeQuestionQuote = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();

function sourceHref(source: AiQuestionSource, quote: string, translated: boolean): string {
  const url = new URL(source.href, "http://tomola.invalid");
  if (source.kind === "material") {
    url.hash = `material:~:text=${encodeURIComponent(clipQuestionText(quote, AI_QUESTION_LIMITS.fragmentChars)).replace(/-/g, "%2D")}`;
    return url.pathname + url.hash;
  }
  const entryId = /^e-(\d+)(?:-|$)/.exec(source.id)![1];
  url.searchParams.set(translated ? "tr" : "orig", entryId);
  if (source.translation) url.searchParams.set("lang", source.translation.lang);
  // Fragments stay in the browser and are bounded separately from the quote.
  const fragment = encodeURIComponent(clipQuestionText(quote, AI_QUESTION_LIMITS.fragmentChars)).replace(/-/g, "%2D");
  url.hash = `${source.kind === "post" ? "p" : "c"}-${entryId}:~:text=${fragment}`;
  return url.pathname + url.search + url.hash;
}

// No unchecked provider text is returned. Source category, author, language
// and destination are always copied from the supplied material, never the model.
export function verifyQuestionAnswer(raw: string, materials: AiQuestionMaterials, options: AnswerVerificationOptions = {}): AiQuestionAnswer | null {
  const result = verifyQuestionAnswerResult(raw, materials, options);
  return result.ok ? result.answer : null;
}

// Remove only explicitly marked views. The caller must verify this as a new answer.
export function dropViewReadings(raw: string): string | null {
  let data: unknown;
  try { data = parseQuestionJson(raw); } catch { return null; }
  if (!data || typeof data !== "object" || !("readings" in data) || !Array.isArray(data.readings)) return null;
  const readings = data.readings.filter(reading => reading?.kind !== "view");
  if (!readings.length || readings.length === data.readings.length) return null;
  return JSON.stringify({ ...data, readings });
}

export type AnswerVerificationReason = "view_not_allowed" | "view_count" | "view_unsupported" | "questions_count" | "question_too_long" | "output_too_long" | "not_json" | "schema" | "readings_count" | "citations_count" | "reading_too_long" | "quote_too_long" | "extra_field" | "unknown_source" | "unknown_author" | "quote_not_found" | "translated_quote_not_found" | "unexpected_translation" | "unexpected_url";
export function verificationRetryNote(reason: AnswerVerificationReason): string {
  switch (reason) {
    case "view_not_allowed":
      return "Omit all views. Return only supported source readings.";
    case "view_count":
      return "Include at most one view, after the source readings.";
    case "view_unsupported":
      return "A view needs source readings and may reuse only their exact citations. Otherwise omit the view.";
    case "quote_not_found":
      return "Every quote must be an exact verbatim contiguous substring copied character-for-character from that source's original text, without ellipses or edits.";
    case "translated_quote_not_found":
      return "Use an exact contiguous substring of the supplied translation for translatedQuote, or translate the cited passage into quoteLanguage when set.";
    case "unexpected_translation":
      return "Omit translatedQuote whenever the cited source has neither a supplied translation nor quoteLanguage.";
    case "unknown_source":
      return "Use only sourceId values present in the supplied materials array.";
    case "unknown_author":
      return "Use @ only for exact author handles listed in the supplied materials' author field; refer to other names or terms without @.";
    case "unexpected_url":
      return "Do not include URLs or web addresses in reading or question text, or @ handles in questions.";
    case "not_json":
      return "Return only one valid JSON object without surrounding commentary.";
    case "schema":
      return "Check all required fields and their types against the exact JSON schema.";
    case "extra_field":
      return "Remove fields not specified for this destination, including any extra fields inside readings and citations.";
    case "questions_count":
    case "question_too_long":
    case "reading_too_long":
    case "quote_too_long":
    case "output_too_long":
      return "Ensure every reading, question, quote and count fits within the stated limits.";
    case "readings_count":
      return "Use one or more supported readings for answered. For askPerson use not_confirmed. Always leave readings empty for not_confirmed.";
    case "citations_count":
      return "Every reading needs at least one supporting citation within the stated limits.";
  }
}

export type AnswerVerificationFailure = { ok: false; reason: AnswerVerificationReason; counts: { readings: number; citations: number } };
export type AnswerVerificationResult = { ok: true; answer: AiQuestionAnswer } | AnswerVerificationFailure;

// Inspect only known array lengths; never retain provider values or schema issues.
export function answerVerificationFailure(reason: AnswerVerificationReason, value?: unknown): AnswerVerificationFailure {
  const readings = value && typeof value === "object" && "readings" in value && Array.isArray(value.readings) ? value.readings : [];
  const citations = readings.reduce((count, reading) => count + (reading && typeof reading === "object" && Array.isArray(reading.citations) ? reading.citations.length : 0), 0);
  return { ok: false, reason, counts: { readings: readings.length, citations } };
}

export function parseQuestionJson(raw: string): unknown {
  return JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, "$1"));
}

export function verifyQuestionAnswerResult(raw: string, materials: AiQuestionMaterials, options: AnswerVerificationOptions = {}): AnswerVerificationResult {
  if (!options.ignoreLengths && raw.length > AI_QUESTION_LIMITS.outputChars) return answerVerificationFailure("output_too_long");
  let value: unknown;
  try { value = parseQuestionJson(raw); }
  catch { return answerVerificationFailure("not_json"); }
  const fail = (reason: AnswerVerificationReason) => answerVerificationFailure(reason, value);
  const surface = surfaceOf(options);
  if ((surface === "public-reply" || surface === "chat") && value && typeof value === "object" && "questions" in value) return fail("extra_field");
  const parsed = (options.ignoreCounts || options.ignoreLengths || surface === "workshop" ? answerSchema(options) : rawAnswerSchema).safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0], field = issue.path.at(-1);
    if (issue.code === "unrecognized_keys") return fail("extra_field");
    if (issue.code === "too_big" || issue.code === "too_small") {
      if (issue.code === "too_big" && issue.path[0] === "questions") return fail(field === "questions" ? "questions_count" : "question_too_long");
      if (field === "readings") return fail("readings_count");
      if (field === "citations") return fail("citations_count");
      if (issue.code === "too_big" && field === "text") return fail("reading_too_long");
      if (issue.code === "too_big" && (field === "quote" || field === "translatedQuote")) return fail("quote_too_long");
    }
    return fail("schema");
  }
  const data = parsed.data;
  if (data.questions?.some(text => /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|tel:|data:|[@＠])/iu.test(text.normalize("NFKC")))) return fail("unexpected_url");
  const questions = data.questions ? { questions: data.questions } : {};
  if (data.status === "not_confirmed") return data.readings.length === 0 ? { ok: true, answer: { status: data.status, ...questions, ...(data.askPerson !== undefined ? { askPerson: data.askPerson } : {}), readings: [], citations: [] } } : fail("readings_count");
  if (data.askPerson || !data.readings.length) return fail("readings_count");
  const views = data.readings.filter(reading => reading.kind === "view");
  if (views.length && (!options.allowView || surface === "workshop")) return fail("view_not_allowed");
  if (views.length > 1) return fail("view_count");
  const sourceReadings = data.readings.filter(reading => reading.kind !== "view");
  if (!sourceReadings.length) return fail("view_unsupported");
  const sources = new Map(materials.sources.map(source => [source.id, source]));
  const citations: AiQuestionCitation[] = [];
  const indices = new Map<string, number>();
  const sourceIndexBySourceId = new Map<string, number>();
  const readings: AiQuestionAnswer["readings"] = [];
  const authors = new Set(materials.sources.map(source => source.author.normalize("NFKC").toLowerCase()));
  // Resolve sources first, even if the provider put its view first.
  for (const reading of [...sourceReadings, ...views]) {
    if ((reading.kind === "view" || !options.allowReadingUrls) && /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|tel:|data:)/iu.test(reading.text.normalize("NFKC"))) return fail("unexpected_url");
    if (mentionCandidates(reading.text).some(({ start, end }) => !authors.has(reading.text.slice(start, end).normalize("NFKC").toLowerCase())
      || HANDLE_REST.test((reading.text[end] ?? "").normalize("NFKC").toLowerCase()))) return fail("unknown_author");
    const references: number[] = [];
    for (const cited of reading.citations) {
      const source = sources.get(cited.sourceId);
      const quote = normalizeQuestionQuote(cited.quote);
      const translatedQuote = cited.translatedQuote ? normalizeQuestionQuote(cited.translatedQuote) : undefined;
      if (!source) return fail("unknown_source");
      if (!quote || !normalizeQuestionQuote(source.original).includes(quote)) return fail("quote_not_found");
      const generatedTranslation = source.kind === "material" && source.quoteLanguage;
      if (generatedTranslation && !translatedQuote) return fail("translated_quote_not_found");
      if (source.translation && (!translatedQuote || !normalizeQuestionQuote(source.translation.text).includes(translatedQuote))) return fail("translated_quote_not_found");
      if (!source.translation && !generatedTranslation && translatedQuote !== undefined) return fail("unexpected_translation");
      const key = JSON.stringify([source.id, quote, translatedQuote]);
      let index = indices.get(key);
      if (reading.kind === "view") {
        // A different verified excerpt of the same source reuses its first citation.
        index ??= sourceIndexBySourceId.get(source.id);
        if (index === undefined) return fail("view_unsupported");
      } else if (index === undefined) {
        if (!options.ignoreCounts && citations.length >= AI_QUESTION_LIMITS.citations) return fail("citations_count");
        citations.push({
          sourceId: source.id, kind: source.kind, field: source.field, author: source.author,
          original: { quote, lang: source.lang, href: sourceHref(source, quote, false) },
          ...(generatedTranslation ? { translation: { quote: translatedQuote!, lang: generatedTranslation, href: sourceHref(source, quote, false), stale: false, generated: true } } : {}),
          ...(source.translation ? { translation: { quote: translatedQuote!, lang: source.translation.lang, href: sourceHref(source, translatedQuote!, true), stale: source.translation.stale } } : {}),
        });
        index = citations.length;
        indices.set(key, index);
        if (!sourceIndexBySourceId.has(source.id)) sourceIndexBySourceId.set(source.id, index);
      }
      references.push(index);
    }
    readings.push({ ...(reading.kind ? { kind: reading.kind } : {}), text: reading.text, citations: [...new Set(references)] });
  }
  return { ok: true, answer: { status: data.status, ...questions, ...(data.askPerson !== undefined ? { askPerson: data.askPerson } : {}), readings, citations } };
}
