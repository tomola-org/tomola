import { afterEach, expect, it, vi } from "vitest";
import { completeNushiAnswer } from "~/lib/nushi-completion.server";
import { AI_QUESTION_LIMITS as limits } from "~/lib/ai-questions";
import { verificationRetryNote } from "~/lib/ai-question-answer.server";
import type { AiQuestionMaterials } from "~/lib/ai-question-materials.server";
import type { CompleteRequest } from "~/lib/llm/completion.server";
import { llmUsage } from "~/lib/db/schema";
import { BudgetPausedError } from "~/lib/llm/errors.server";
import { createTestDb } from "./helpers/db";

afterEach(() => vi.restoreAllMocks());
const materials: AiQuestionMaterials = { sources: Array.from({ length: 10 }, (_, i) => ({ id: `e-${i + 1}-body`, kind: "post", field: "body", author: "@writer", lang: "en", sourceHash: "hash", href: `/t/${i + 1}`, original: `Passage ${i + 1}. ` + "x".repeat(700) })), scope: { sources: 10, replies: 0, truncated: false } };
const cite = (index: number) => ({ sourceId: materials.sources[index - 1].id, quote: `Passage ${index}.` });
const reading = (indices = [1], text = "The supplied posts discuss an orchard.") => ({ text, citations: indices.map(cite) });
const raw = (readings = [reading()], extra = {}) => JSON.stringify({ status: "answered", readings, ...extra });
const nine = raw([reading([1, 2, 3, 4, 5]), reading([6, 7, 8, 9])]);
const prompt = { system: "Use only supplied evidence.", user: "SAME_MATERIALS", maxOutputTokens: limits.outputTokens };

async function run(outputs: string[], destination: "public-reply" | "chat" | "private" = "public-reply", { voiceApplied = false, supplied = materials } = {}) {
  const db = await createTestDb();
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const complete = vi.fn(async (_req: CompleteRequest) => ({ text: outputs[Math.min(complete.mock.calls.length - 1, outputs.length - 1)], inputTokens: 1000, outputTokens: 200 }));
  const result = await completeNushiAnswer(db, { engine: "gemini", model: "gemini-3.5-flash-lite", complete }, prompt, supplied, { destination, voiceApplied, clock: () => new Date(), env: {} });
  return { result, complete, usage: await db.select().from(llmUsage), info };
}

it.each(["public-reply", "chat"] as const)("regenerates once for nine citations and meters both %s calls", async destination => {
  const r = await run([nine, raw([reading([1, 2]), reading([3])])], destination);
  expect(r.result).toMatchObject({ ok: true, truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
  const retry = r.complete.mock.calls[1][0];
  expect(retry.user).toBe(prompt.user);
  expect(retry.system).toContain(prompt.system);
  expect(retry.system).toMatch(/citations_count: 9, limit 8/);
  expect(retry.system).not.toContain("Passage");
  expect(r.usage).toHaveLength(2);
  for (const row of r.usage) expect(row).toMatchObject({ purpose: "ask_village", reserved: false, inputTokens: 1000, outputTokens: 200, costUsdMicro: expect.any(Number) });
  expect(r.usage.every(row => row.costUsdMicro > 0)).toBe(true);
  expect(JSON.stringify(r.info.mock.calls)).not.toMatch(/Passage|orchard|SAME_MATERIALS/);
});

it("does not count another excerpt in a view as a ninth citation or request a retry for it", async () => {
  const supplied = { ...materials, sources: materials.sources.map((source, i) => i ? source : { ...source, author: "@another" }) };
  const view = { kind: "view", text: "I disagree.", citations: [{ ...cite(1), quote: "Passage 1" }] };
  const response = (text: string) => raw([reading([1, 2, 3, 4], text), reading([5, 6, 7, 8]), view]);
  const valid = response("The posts differ.");
  const first = await run([valid], "public-reply", { supplied });
  expect(first.complete).toHaveBeenCalledTimes(1);
  expect(first.result).toMatchObject({ ok: true, answer: { readings: [{}, {}, { kind: "view", citations: [1] }] } });
  const retry = await run([response("x".repeat(limits.readingChars + 1)), valid], "public-reply", { supplied });
  const note = retry.complete.mock.calls[1][0].system;
  expect(note).toContain("reading_too_long");
  expect(note).not.toContain("citations_count");
});

it("never salvages an oversized answer by discarding later sources", async () => {
  const oversized = raw([reading([1, 2, 3, 4, 5, 6]), reading([7, 8, 9]), reading([10]), reading([2, 10]), reading([1])]);
  const r = await run([oversized, oversized]);
  expect(r.complete).toHaveBeenCalledTimes(2);
  expect(r.result).toMatchObject({ ok: false, truncated: false });
  expect(r.complete.mock.calls[1][0].system).toMatch(/decoration.*follow-up questions.*view.*conditions.*dissent.*attribution/);
});

it.each(["chat", "public-reply", "private"] as const)("only drops an invalid view after retrying %s and rechecks all sources", async destination => {
  const view = { ...reading([2], "I disagree."), kind: "view" };
  const invalid = raw([view, reading()]);
  const r = await run([invalid, invalid], destination);
  expect(r.complete).toHaveBeenCalledTimes(2);
  expect(r.complete.mock.calls[1][0].system).toContain(verificationRetryNote("view_not_allowed"));
  expect(r.result).toMatchObject({ ok: true, truncated: false, answer: { readings: [{ text: reading().text, citations: [1] }] } });
  const url = reading([1], "Visit https://example.org");
  const recovered = await run([invalid, raw([url, view])], destination);
  expect(recovered.result.ok).toBe(destination !== "private");
  if (destination !== "private") {
    const styled = await run([invalid, raw([url, view])], destination, { voiceApplied: true });
    expect(styled.result.ok).toBe(false);
  }
  for (const source of [reading([1], "@outsider"), reading([1], "x".repeat(1201)), reading([1,2,3,4,5,6,7,8,9]), { ...reading(), citations: [{ ...cite(1), quote: "wrong" }] }]) {
    const rejected = await run([invalid, raw([source, view])], destination);
    expect(rejected.result.ok).toBe(false);
    expect(rejected.complete).toHaveBeenCalledTimes(2);
  }
});

it("accepts prose beyond the soft target without a retry", async () => {
  const r = await run([raw([reading([1], "x".repeat(500))])], "chat");
  expect(r.complete).toHaveBeenCalledTimes(1);
  expect(r.result).toMatchObject({ ok: true, truncated: false });
});

it.each([
  ["readings_count", raw(Array.from({ length: 5 }, () => reading()))],
  ["reading_too_long", raw([reading([1], "x".repeat(limits.readingChars + 1))])],
  ["quote_too_long", raw([{ ...reading(), citations: [{ sourceId: "e-1-body", quote: "x".repeat(limits.quoteChars + 1) }] }])],
  ["output_too_long", raw() + " ".repeat(limits.outputChars)],
])("regenerates a valid answer after %s", async (reason, oversized) => {
  const r = await run([oversized, raw()]);
  expect(r.result).toMatchObject({ ok: true, truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
  expect(r.complete.mock.calls[1][0].system).toContain(reason);
});

it.each([
  ["reading_too_long", raw([reading([1], "x".repeat(limits.readingChars + 1))])],
  ["quote_too_long", raw([{ ...reading(), citations: [{ sourceId: "e-1-body", quote: "x".repeat(limits.quoteChars + 1) }] }])],
  ["output_too_long", raw() + " ".repeat(limits.outputChars)],
])("does not trim or regenerate again after a persistent %s", async (reason, oversized) => {
  const r = await run([oversized, oversized]);
  expect(r.result).toMatchObject({ ok: false, reason, truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
});

const verificationFailures = [
  ["quote_not_found", raw([{ ...reading(), citations: [{ ...cite(1), quote: "INVENTED" }] }])],
  ["unknown_source", raw([{ ...reading(), citations: [{ ...cite(1), sourceId: "unknown" }] }])],
  ["unknown_author", raw([reading([1], "@outsider asks for review.")])],
  ["unknown_author", raw(Array.from({ length: 5 }, () => reading([1], "@outsider asks for review.")))],
  ["unknown_author", raw([reading([1], "@outsider " + "x".repeat(limits.readingChars))])],
  ["extra_field", raw([reading()], { extra: "INVENTED" })],
  ["extra_field", raw(Array.from({ length: 5 }, () => reading()), { extra: "INVENTED" })],
  ["quote_not_found", raw([reading([1, 2, 3, 4, 5]), { ...reading([6, 7, 8, 9]), citations: [cite(6), cite(7), cite(8), { ...cite(9), quote: "INVENTED" }] }])],
  ["readings_count", raw([])],
  ["citations_count", raw([{ ...reading(), citations: [] }])],
] as const;

it.each(verificationFailures)("regenerates once after content or missing-evidence failures (%s) %#", async (reason, invalid) => {
  const r = await run([invalid, raw()]);
  expect(r.result).toMatchObject({ ok: true, truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
  expect(r.info.mock.calls[0]).toEqual(["Nushi answer regeneration", { reason }]);
  const retry = r.complete.mock.calls[1][0];
  expect(retry.user).toBe(prompt.user);
  expect(retry.system).toContain(prompt.system);
  expect(retry.system).toContain(verificationRetryNote(reason));
  expect(retry.system).not.toContain("INVENTED");
  expect(retry.system).not.toContain("@outsider");
});

it.each(verificationFailures)("does not trim or regenerate again after persistent content or missing-evidence failures (%s) %#", async (reason, invalid) => {
  const r = await run([invalid, invalid]);
  expect(r.result).toMatchObject({ ok: false, reason, truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
});

it("checks quotations retained after the second response and refuses content errors", async () => {
  const invalid = raw([reading([1, 2, 3, 4, 5]), { text: "Second", citations: [cite(6), { ...cite(7), quote: "INVENTED" }, cite(8), cite(9)] }]);
  const r = await run([nine, invalid]);
  expect(r.result).toMatchObject({ ok: false, reason: "quote_not_found", truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
});

it("checks the budget again before the regeneration call", async () => {
  const db = await createTestDb(), env = { VILLAGE_NUSHI_LLM_MONTHLY_BUDGET_USD: "10" };
  vi.spyOn(console, "info").mockImplementation(() => {});
  const complete = vi.fn(async () => { env.VILLAGE_NUSHI_LLM_MONTHLY_BUDGET_USD = "0"; return { text: nine, inputTokens: 1000, outputTokens: 200 }; });
  await expect(completeNushiAnswer(db, { engine: "gemini", model: "gemini-3.5-flash-lite", complete }, prompt, materials, { clock: () => new Date(), env })).rejects.toBeInstanceOf(BudgetPausedError);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(await db.select().from(llmUsage)).toHaveLength(1);
});

it.each(["public-reply", "chat"] as const)("accepts fenced JSON through both %s size checks", async destination => {
  const r = await run(["```json\n" + nine + "\n```", "```\n" + raw() + "\n```"], destination);
  expect(r.result).toMatchObject({ ok: true, truncated: false });
  expect(r.complete).toHaveBeenCalledTimes(2);
});
