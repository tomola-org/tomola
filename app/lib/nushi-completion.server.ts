import type { Db } from "./db/client.server";
import type { AiQuestionMaterials } from "./ai-question-materials.server";
import { parseQuestionJson, normalizeQuestionQuote, verificationRetryNote, type AnswerVerificationReason } from "./ai-question-answer.server";
import { AI_QUESTION_LIMITS as limits, type AiQuestionAnswer } from "./ai-questions";
import { verifyNushiAnswerResult } from "./nushi-answer.server";
import type { CompleteRequest, JsonCompleter } from "./llm/completion.server";
import { meteredEngine } from "./llm/metering.server";
import type { LlmEnv } from "./llm/types";

const limitReasons = new Set<AnswerVerificationReason>(["readings_count", "citations_count", "reading_too_long", "quote_too_long", "output_too_long"]);
type RawCitation = { sourceId: string; quote: string; translatedQuote?: string };
type RawAnswer = { readings: Array<{ text: string; citations: RawCitation[] }> };

// Called only after checking the full structure and content with relaxed limits.
function excesses(raw: string) {
  const value = parseQuestionJson(raw) as RawAnswer;
  const readings = value.readings ?? [];
  const citations = readings.flatMap(reading => reading.citations);
  const distinct = new Set(citations.map(c => JSON.stringify([c.sourceId, normalizeQuestionQuote(c.quote), c.translatedQuote ? normalizeQuestionQuote(c.translatedQuote) : undefined]))).size;
  return [
    { reason: "readings_count", actual: readings.length, limit: limits.readings },
    { reason: "citations_count", actual: Math.max(distinct, ...readings.map(r => r.citations.length)), limit: limits.citations },
    { reason: "reading_too_long", actual: Math.max(0, ...readings.map(r => r.text.trim().length)), limit: limits.readingChars },
    { reason: "quote_too_long", actual: Math.max(0, ...citations.flatMap(c => [c.quote.trim().length, c.translatedQuote?.trim().length ?? 0])), limit: limits.quoteChars },
    { reason: "output_too_long", actual: raw.length, limit: limits.outputChars },
  ].filter(item => item.actual > item.limit);
}

function boundedAnswer(answer: AiQuestionAnswer) {
  const kept = new Set<number>();
  const readings = answer.readings.slice(0, limits.readings).flatMap(reading => {
    const citations = reading.citations.filter(index => {
      if (kept.has(index)) return true;
      if (kept.size >= limits.citations) return false;
      kept.add(index);
      return true;
    }).map(index => {
      const citation = answer.citations[index - 1];
      return { sourceId: citation.sourceId, quote: citation.original.quote, ...(citation.translation ? { translatedQuote: citation.translation.quote } : {}) };
    });
    return citations.length ? [{ text: reading.text, citations }] : [];
  });
  return JSON.stringify({ status: answer.status, readings });
}

export async function completeNushiAnswer(db: Db, completer: JsonCompleter, prompt: CompleteRequest, materials: AiQuestionMaterials,
  options: { destination?: "public-reply" | "chat"; voiceApplied?: boolean; clock: () => Date; env: LlmEnv }) {
  const { destination = "public-reply", clock, env } = options;
  const verification = { voiceApplied: options.voiceApplied };
  const metered = meteredEngine(db, { purpose: "ask_village", clock, env });
  const complete = async (request: CompleteRequest) => {
    const { result } = await metered.complete(completer, request);
    return result.text;
  };
  let raw = await complete(prompt);
  let verified = verifyNushiAnswerResult(raw, materials, destination, verification);
  if (verified.ok) return { ...verified, truncated: false };
  let retryNote: string | undefined;
  if (limitReasons.has(verified.reason)) {
    // A size failure must never conceal an invalid quote, source or extra field.
    const content = verifyNushiAnswerResult(raw, materials, destination, { ...verification, ignoreCounts: true, ignoreLengths: true });
    if (content.ok) {
      const exceeded = excesses(raw);
      if (exceeded.length) {
        console.info("Nushi answer regeneration", { limits: exceeded });
        retryNote = `The previous answer exceeded these limits: ${exceeded.map(item => `${item.reason}: ${item.actual}, limit ${item.limit}`).join("; ")}. Return a shorter answer in the same JSON shape using the same supplied materials. Preserve attribution, conditions and reservations. This is the only regeneration.`;
      }
    } else {
      verified = content;
    }
  }
  if (!retryNote) {
    console.info("Nushi answer regeneration", { reason: verified.reason });
    retryNote = verificationRetryNote(verified.reason) + " Return a corrected answer in the same JSON shape using the same supplied materials. This is the only regeneration.";
  }
  raw = await complete({ ...prompt, system: prompt.system + "\n" + retryNote });
  verified = verifyNushiAnswerResult(raw, materials, destination, verification);
  if (verified.ok || !limitReasons.has(verified.reason)) return { ...verified, truncated: false };
  const content = verifyNushiAnswerResult(raw, materials, destination, { ...verification, ignoreCounts: true, ignoreLengths: true });
  if (!content.ok) return { ...content, truncated: false };
  if (!["citations_count", "readings_count"].includes(verified.reason)) return { ...verified, truncated: false };
  const countOnly = verifyNushiAnswerResult(raw, materials, destination, { ...verification, ignoreCounts: true });
  if (!countOnly.ok) return { ...countOnly, truncated: false };
  const bounded = verifyNushiAnswerResult(boundedAnswer(countOnly.answer), materials, destination, verification);
  if (!bounded.ok) return { ...bounded, truncated: false };
  console.info("Nushi answer bounded", { reason: verified.reason, before: verified.counts, after: { readings: bounded.answer.readings.length, citations: bounded.answer.citations.length } });
  return { ...bounded, truncated: true };
}
