import type { Db } from "./db/client.server";
import type { AiQuestionMaterials } from "./ai-question-materials.server";
import { parseQuestionJson, normalizeQuestionQuote, verificationRetryNote, verifyQuestionAnswerResult, dropViewReadings, type AnswerVerificationReason, type AnswerVerificationOptions } from "./ai-question-answer.server";
import { canOfferNushiView, nushiCoverage, type NushiSurface } from "./nushi-coverage.server";
import { AI_QUESTION_LIMITS as limits } from "./ai-questions";
import { verifyNushiAnswerResult } from "./nushi-answer.server";
import type { CompleteRequest, JsonCompleter } from "./llm/completion.server";
import { meteredEngine } from "./llm/metering.server";
import type { LlmEnv } from "./llm/types";

const limitReasons = new Set<AnswerVerificationReason>(["questions_count", "question_too_long", "readings_count", "citations_count", "reading_too_long", "quote_too_long", "output_too_long"]);
type RawCitation = { sourceId: string; quote: string; translatedQuote?: string };
type RawAnswer = { questions?: string[]; readings: Array<{ text: string; citations: RawCitation[] }> };

// Called only after checking the full structure and content with relaxed limits.
function excesses(raw: string, surface: NushiSurface) {
  const value = parseQuestionJson(raw) as RawAnswer;
  const readings = value.readings ?? [];
  const citations = readings.flatMap(reading => reading.citations);
  const distinct = new Set(citations.map(c => JSON.stringify([c.sourceId, normalizeQuestionQuote(c.quote), c.translatedQuote ? normalizeQuestionQuote(c.translatedQuote) : undefined]))).size;
  return [
    { reason: "questions_count", actual: value.questions?.length ?? 0, limit: surface === "workshop" ? 3 : 1 },
    { reason: "question_too_long", actual: Math.max(0, ...(value.questions ?? []).map(q => q.trim().length)), limit: 200 },
    { reason: "readings_count", actual: readings.length, limit: limits.readings },
    { reason: "citations_count", actual: Math.max(distinct, ...readings.map(r => r.citations.length)), limit: limits.citations },
    { reason: "reading_too_long", actual: Math.max(0, ...readings.map(r => r.text.trim().length)), limit: limits.readingChars },
    { reason: "quote_too_long", actual: Math.max(0, ...citations.flatMap(c => [c.quote.trim().length, c.translatedQuote?.trim().length ?? 0])), limit: limits.quoteChars },
    { reason: "output_too_long", actual: raw.length, limit: limits.outputChars },
  ].filter(item => item.actual > item.limit);
}

type CompletionOptions = {
  destination?: NushiSurface;
  voiceApplied?: boolean;
  clock: () => Date;
  env: LlmEnv;
  beforeFirst?: () => Promise<void>;
  canRetry?: () => Promise<boolean>;
};

export async function completeNushiAnswer(db: Db, completer: JsonCompleter, prompt: CompleteRequest, materials: AiQuestionMaterials, options: CompletionOptions) {
  const { destination = "public-reply", clock, env } = options;
  const privateQuestion = destination === "private" || destination === "workshop";
  const allowView = canOfferNushiView(destination, nushiCoverage(materials.sources, materials.scope.truncated));
  const metered = meteredEngine(db, { purpose: privateQuestion ? "ask" : "ask_village", clock, env });
  function verify(raw: string, overrides: AnswerVerificationOptions = {}) {
    const verification = { surface: destination, allowView, ...overrides };
    if (destination === "chat" || destination === "public-reply") {
      return verifyNushiAnswerResult(raw, materials, destination, { ...verification, voiceApplied: options.voiceApplied });
    }
    const result = verifyQuestionAnswerResult(raw, materials, verification);
    return { ...result, clarificationNeeded: false };
  }

  let request = prompt;
  for (let attempt = 1; ; attempt++) {
    const { result: { text: raw } } = await metered.complete(completer, request, attempt === 1 ? options.beforeFirst : undefined);
    const verified = verify(raw);
    if (verified.ok) return { ...verified, truncated: false };

    // An overflow can mask an invalid source, quotation or field.
    const content = verify(raw, { ignoreCounts: true, ignoreLengths: true });
    const failure = content.ok ? verified : content;
    const { reason, counts } = failure;
    if (privateQuestion) console.warn("Private question verification failed", { reason, counts, attempt });
    if (attempt === 2) {
      const withoutView = dropViewReadings(raw);
      if (withoutView) {
        const checked = verify(withoutView, { allowView: false, allowReadingUrls: false });
        if (checked.ok) return { ...checked, truncated: false };
      }
      return { ...failure, truncated: false };
    }
    if (options.canRetry && !await options.canRetry()) return { ...failure, truncated: false };

    const exceeded = content.ok && limitReasons.has(reason) ? excesses(raw, destination) : [];
    if (!privateQuestion) console.info("Nushi answer regeneration", exceeded.length ? { limits: exceeded } : { reason });
    const note = exceeded.length
      ? `The previous answer exceeded these limits: ${exceeded.map(item => `${item.reason}: ${item.actual}, limit ${item.limit}`).join("; ")}. Remove decoration first, then follow-up questions, then the view. Preserve important conditions, reservations, dissent and attribution.`
      : verificationRetryNote(reason);
    request = { ...prompt, system: prompt.system + "\n" + note + " Return a corrected answer in the same JSON shape using the same supplied materials. This is the only retry." };
  }
}
