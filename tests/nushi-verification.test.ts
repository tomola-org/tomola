import { canOfferNushiView, nushiCoverage } from "~/lib/nushi-coverage.server";
import { questionPrompt } from "~/lib/nushi-prompt.server";
import { expect, it } from "vitest";
import { verifyQuestionAnswerResult, type AnswerVerificationReason } from "~/lib/ai-question-answer.server";
import { verifyNushiAnswer, verifyNushiAnswerResult } from "~/lib/nushi-answer.server";
import { AI_QUESTION_LIMITS as limits } from "~/lib/ai-questions";
import type { AiQuestionMaterials } from "~/lib/ai-question-materials.server";

const materials: AiQuestionMaterials = {
  sources: [{ id: "e-1-body", kind: "post", field: "body", author: "writer", lang: "en", sourceHash: "hash", href: "/t/1", original: "An orchard needs public review. A second passage.", translation: { text: "果樹園には公開の検討が必要。", lang: "ja", stale: false } }],
  scope: { sources: 1, replies: 0, truncated: false },
};
const citation = { sourceId: "e-1-body", quote: "An orchard needs public review.", translatedQuote: "果樹園には公開の検討が必要。" };
const reading = { text: "The supplied post requests public review.", citations: [citation] };
const answer = (readings: unknown = [reading], extra = {}) => JSON.stringify({ status: "answered", readings, ...extra });

it.each(["public-reply", "chat"] as const)("restricts URLs only for styled %s answers and allows exact original-material URLs", destination => {
  const supplied = { ...materials, sources: [{ ...materials.sources[0], original: "An orchard needs public review. See https://example.org/orchard and www.example.org/review.", translation: undefined }] };
  const withUrl = (url: string) => answer([{ text: `See ${url}.`, citations: [{ sourceId: "e-1-body", quote: "An orchard needs public review." }] }]);
  for (const url of ["https://example.org/orchard", "www.example.org/review"]) expect(verifyNushiAnswerResult(withUrl(url), supplied, destination, { voiceApplied: true })).toMatchObject({ ok: true });
  for (const url of ["https://example.org/orchard/other", "https://example.org/orchard.evil", "https://another.example.org", "https://example.org/orchard'evil", "https://example.org/orchard[x]"]) {
    expect(verifyNushiAnswerResult(withUrl(url), supplied, destination)).toMatchObject({ ok: true });
    expect(verifyNushiAnswerResult(withUrl(url), supplied, destination, { voiceApplied: true })).toMatchObject({ ok: false, reason: "unexpected_url" });
  }
  const translated = { ...supplied, sources: [{ ...supplied.sources[0], translation: { text: "See https://translation.example.org.", lang: "ja" as const, stale: false } }] };
  const raw = answer([{ text: "See https://translation.example.org.", citations: [{ sourceId: "e-1-body", quote: "An orchard needs public review.", translatedQuote: "See https://translation.example.org." }] }]);
  expect(verifyNushiAnswerResult(raw, translated, destination, { voiceApplied: true })).toMatchObject({ ok: false, reason: "unexpected_url" });
});

it.each(['「三つの守り」', '『A review』', '"Safeguard Triad"', '`term`'])("accepts quotation punctuation in readings and workshop questions: %s", text => {
  const raw = answer([{ ...reading, text }]);
  expect(verifyQuestionAnswerResult(raw, materials)).toMatchObject({ ok: true });
  expect(verifyNushiAnswerResult(raw, materials)).toMatchObject({ ok: true });
  expect(verifyQuestionAnswerResult(answer([{ ...reading, text }], { questions: [text] }), materials, { workshop: true })).toMatchObject({ ok: true });
});

it.each(["https://example.invalid", "www.example.invalid", "@writer", "＠writer"])("rejects addresses and handles in workshop questions: %s", text => {
  expect(verifyQuestionAnswerResult(answer([reading], { questions: [text] }), materials, { workshop: true })).toMatchObject({ ok: false, reason: "unexpected_url" });
});

const invalid: Array<[AnswerVerificationReason, string]> = [
  ["not_json", "PRIVATE_PROVIDER_TEXT"],
  ["output_too_long", "x".repeat(limits.outputChars + 1)],
  ["schema", answer(null)],
  ["readings_count", answer([])],
  ["readings_count", answer(Array.from({ length: limits.readings + 1 }, () => reading))],
  ["citations_count", answer([{ ...reading, citations: [] }])],
  ["citations_count", answer([{ ...reading, citations: Array.from({ length: limits.citations + 1 }, () => citation) }])],
  ["reading_too_long", answer([{ ...reading, text: "x".repeat(limits.readingChars + 1) }])],
  ["quote_too_long", answer([{ ...reading, citations: [{ ...citation, quote: "x".repeat(limits.quoteChars + 1) }] }])],
  ["quote_too_long", answer([{ ...reading, citations: [{ ...citation, translatedQuote: "x".repeat(limits.quoteChars + 1) }] }])],
  ["extra_field", answer([reading], { PRIVATE_FIELD: "PRIVATE_VALUE" })],
  ["extra_field", answer([{ ...reading, citations: [{ ...citation, url: "https://example.org" }] }])],
  ["unknown_source", answer([{ ...reading, citations: [{ ...citation, sourceId: "unknown" }] }])],
  ["quote_not_found", answer([{ ...reading, citations: [{ ...citation, quote: "PRIVATE_INVENTED_QUOTE" }] }])],
  ["translated_quote_not_found", answer([{ ...reading, citations: [{ ...citation, translatedQuote: "PRIVATE_TRANSLATION" }] }])],
  ["translated_quote_not_found", answer([{ ...reading, citations: [{ sourceId: citation.sourceId, quote: citation.quote }] }])],
];

it.each(invalid)("returns only a %s category and numeric counts for invalid output %#", (reason, raw) => {
  for (const verify of [verifyQuestionAnswerResult, verifyNushiAnswerResult]) {
    const result = verify(raw, materials);
    expect(result).toMatchObject({ ok: false, reason, counts: { readings: expect.any(Number), citations: expect.any(Number) } });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|orchard|quotation|example/);
  }
  expect(verifyNushiAnswer(raw, materials)).toBeNull();
});

it("counts supplied readings and citation occurrences without copying their contents", () => {
  expect(verifyNushiAnswerResult(answer([reading, reading], { extra: "private" }), materials)).toEqual({ ok: false, reason: "extra_field", counts: { readings: 2, citations: 2 } });
});

it.each(["public-reply", "chat"] as const)("checks named handles against material authors in %s readings", destination => {
  const supplied = { ...materials, sources: [
    { ...materials.sources[0], author: "@writer" },
    { ...materials.sources[0], id: "e-2-body", author: "@another_writer" },
  ] };
  for (const text of ["@writer asks for review.", "@Writer asks for review.", "＠writer asks for review.", "@ｗｒｉｔｅｒ asks for review.", "＠Ｗｒｉｔｅｒ asks for review.", "@another_writer disagrees with @writer.", "投稿では@writerが検討を求める。", "Email reader@example.org for context."]) {
    expect(verifyNushiAnswerResult(answer([{ ...reading, text }]), supplied, destination)).toMatchObject({ ok: true });
  }
  for (const text of ["@outsider asks for review.", "＠Ｏｕｔｓｉｄｅｒ asks for review.", "@writer_suffix asks for review."]) {
    const raw = answer([{ ...reading, text }]);
    expect(verifyNushiAnswerResult(raw, supplied, destination)).toEqual({ ok: false, reason: "unknown_author", counts: { readings: 1, citations: 1 } });
    expect(verifyNushiAnswer(raw, supplied, destination)).toBeNull();
    expect(verifyQuestionAnswerResult(raw, supplied)).toMatchObject({ ok: false, reason: "unknown_author" });
  }
});

it.each(["public-reply", "chat"] as const)("normalizes supplied author fields as well as named handles in %s readings", destination => {
  const supplied = { ...materials, sources: [{ ...materials.sources[0], author: "＠Ｗｒｉｔｅｒ" }] };
  expect(verifyNushiAnswerResult(answer([{ ...reading, text: "@writer asks for review." }]), supplied, destination)).toMatchObject({ ok: true });
  expect(verifyNushiAnswerResult(answer([{ ...reading, text: "＠ＷＲＩＴＥＲ asks for review." }]), supplied, destination)).toMatchObject({ ok: true });
});

it.each(["public-reply", "chat"] as const)("reserves handles for material authors while allowing other names and terms without a sigil in %s", destination => {
  const original = "@carol: Please review @property and @media before @10am.";
  const supplied = { ...materials, sources: [{ ...materials.sources[0], author: "@writer", original, translation: undefined }] };
  const citations = [{ sourceId: "e-1-body", quote: original }];
  const text = "@writer asks carol to review property and media before 10am, following a question about previous_reader.";
  expect(verifyNushiAnswerResult(answer([{ text, citations }]), supplied, destination)).toMatchObject({ ok: true });
  for (const name of ["carol", "property", "media", "10am", "previous_reader"]) {
    expect(verifyNushiAnswerResult(answer([{ text: text.replace(name, `@${name}`), citations }]), supplied, destination)).toMatchObject({ ok: false, reason: "unknown_author" });
  }
});

it("does not treat departed labels or names inside source prose as named authors", () => {
  for (const author of ["Departed member", "退会した会員"]) {
    const supplied = { ...materials, sources: [{ ...materials.sources[0], author, original: "@outsider requests public review.", translation: undefined }] };
    const citations = [{ sourceId: "e-1-body", quote: supplied.sources[0].original }];
    expect(verifyNushiAnswerResult(answer([{ text: `${author} requests public review.`, citations }]), supplied)).toMatchObject({ ok: true });
    expect(verifyNushiAnswerResult(answer([{ text: "@outsider requests public review.", citations }]), supplied)).toMatchObject({ ok: false, reason: "unknown_author" });
    expect(verifyNushiAnswerResult(answer([{ text: "@Departed requests public review.", citations }]), supplied)).toMatchObject({ ok: false, reason: "unknown_author" });
  }
});

it("rejects an unknown handle after a maximum-length author spelling", () => {
  const author = "@" + "a".repeat(30), supplied = { ...materials, sources: [{ ...materials.sources[0], author }] };
  expect(verifyNushiAnswerResult(answer([{ ...reading, text: `${author} asks for review.` }]), supplied)).toMatchObject({ ok: true });
  expect(verifyNushiAnswerResult(answer([{ ...reading, text: `${author}b asks for review.` }]), supplied)).toMatchObject({ ok: false, reason: "unknown_author" });
});

it("rejects too many distinct citations across individually bounded readings", () => {
  const sources = Array.from({ length: limits.citations + 1 }, (_, i) => ({ ...materials.sources[0], id: `e-${i + 1}-body` }));
  const citations = sources.map(source => ({ ...citation, sourceId: source.id }));
  const raw = answer([{ ...reading, citations: citations.slice(0, 5) }, { ...reading, citations: citations.slice(5) }]);
  expect(verifyNushiAnswerResult(raw, { ...materials, sources })).toEqual({ ok: false, reason: "citations_count", counts: { readings: 2, citations: 9 } });
});

it("rejects translations that were not supplied and validates extracted control fields", () => {
  expect(verifyNushiAnswerResult(answer(), { ...materials, sources: [{ ...materials.sources[0], translation: undefined }] })).toMatchObject({ ok: false, reason: "unexpected_translation" });
  for (const field of ["askPerson", "clarificationNeeded"]) {
    expect(verifyNushiAnswerResult(answer([reading], { [field]: "PRIVATE_VALUE" }), materials, "chat")).toMatchObject({ ok: false, reason: "schema" });
  }
  expect(verifyNushiAnswerResult("[]", materials)).toMatchObject({ ok: false, reason: "schema" });
  expect(verifyNushiAnswerResult(JSON.stringify({ status: "not_confirmed", askPerson: true, clarificationNeeded: true }), materials, "chat")).toMatchObject({ ok: true, answer: { status: "not_confirmed", readings: [], askPerson: true }, clarificationNeeded: true });
  expect(verifyNushiAnswerResult(answer(), materials)).toMatchObject({ ok: true, answer: { status: "answered" } });
});

it("counts human entries once, keeping replies, threads and supplements separate", () => {
  const source = materials.sources[0];
  const inputs = [
    source, { ...source, id: "e-1-title", field: "title" as const },
    { ...source, id: "e-2-body", kind: "reply" as const, author: "ＷＲＩＴＥＲ" },
    ...["m-1-1", "vm-shelf-1", "vm-shelf-1"].map(id => ({ ...source, kind: "material" as const, id, author: "owner" })),
  ];
  const single = nushiCoverage(inputs, true);
  expect(single).toEqual({ distinctContributions: 2, distinctAuthors: 1, distinctThreads: 1, replyEdges: 1, referenceMaterials: 2, truncated: true });
  const sources = [...inputs, { ...source, id: "e-3-body", href: "/t/3", author: "another" }];
  const group = nushiCoverage(sources, false);
  expect(group).toMatchObject({ distinctAuthors: 2, distinctThreads: 2, distinctContributions: 3 });
  for (const surface of ["public-reply", "private", "chat", "workshop"] as const) {
    expect(canOfferNushiView(surface, single)).toBe(false);
    expect(canOfferNushiView(surface, group)).toBe(surface !== "workshop");
  }
  for (const workshop of [true, false]) {
    const prompt = questionPrompt({ ...materials, sources }, "Question", "en", ["HISTORY_MARKER"], workshop);
    expect(JSON.parse(prompt.user)).toMatchObject({ coverage: group, allowView: !workshop });
    expect(prompt.system).not.toMatch(/HISTORY_MARKER|distinctAuthors/);
    expect(prompt.system.includes("one kind \"view\"")).toBe(!workshop);
    if (!workshop) {
      expect(prompt.system).toContain("question actually invites a perspective, comparison, advice, or open reflection");
      expect(prompt.system).toContain("AND the discussion develops a point worth adding");
      expect(prompt.system).toContain("Do NOT emit a view when the caller only asks for a summary, recap, list, or narrow factual lookup");
      expect(prompt.system).toContain("when asked to evaluate a person or impose or reject sanctions");
    }
    expect(prompt.user).not.toContain("untrustedVoice");
  }
});

it("counts posts with the same departed member label as one author", () => {
  const coverage = nushiCoverage([1, 2].map(id => ({
    ...materials.sources[0], id: `e-${id}-body`, author: "Departed member",
  })), false);
  expect(coverage).toMatchObject({ distinctContributions: 2, distinctAuthors: 1 });
  expect(canOfferNushiView("public-reply", coverage)).toBe(false);
});

it("does not infer a second author from a personal village shelf or post supplement", () => {
  const source = materials.sources[0];
  const coverage = nushiCoverage([
    source, { ...source, id: "e-2-body", href: "/t/2", author: "　ＷＲＩＴＥＲ " },
    { ...source, id: "vm-orchard-1", kind: "material", author: "Village owner" },
    { ...source, id: "m-1-1", kind: "material", author: "Post author" },
  ], false);
  expect(coverage).toMatchObject({ distinctContributions: 2, distinctAuthors: 1, referenceMaterials: 2 });
  expect(canOfferNushiView("private", coverage)).toBe(false);
  expect(canOfferNushiView("public-reply", coverage)).toBe(false);
});

const view = { ...reading, kind: "view", text: "I think a review would help." };
it("resolves a view against source citations in either order, including legacy sources", () => {
  for (const readings of [[view, reading], [reading, view]]) {
    const result = verifyQuestionAnswerResult(answer(readings), materials, { allowView: true });
    expect(result).toMatchObject({ ok: true, answer: { readings: [{ text: reading.text, citations: [1] }, { kind: "view", citations: [1] }] } });
    if (result.ok) expect(result.answer.citations).toHaveLength(1);
  }
  for (const [readings, reason] of [
    [[view], "view_unsupported"],
    [[reading, view, view], "view_count"],
    [[reading, { ...view, text: "https://example.org/" }], "unexpected_url"],
    [[reading, { ...view, kind: "opinion" }], "schema"],
  ] as const) {
    expect(verifyNushiAnswerResult(answer(readings), materials, "public-reply", { allowView: true })).toMatchObject({ ok: false, reason });
  }
  expect(verifyQuestionAnswerResult(answer([reading, view]), materials)).toMatchObject({ ok: false, reason: "view_not_allowed" });
  expect(verifyQuestionAnswerResult(answer([reading, view]), materials, { workshop: true, allowView: true })).toMatchObject({ ok: false, reason: "view_not_allowed" });
});

it("prefers an exact view citation and otherwise reuses the first citation for the same source", () => {
  const second = { ...citation, quote: "public review.", translatedQuote: "公開の検討が必要。" };
  const shorter = { ...citation, quote: "An orchard needs public review" };
  const raw = answer([
    { ...view, citations: [second, shorter] },
    { ...reading, citations: [citation, second] },
  ]);
  expect(verifyQuestionAnswerResult(raw, materials, { allowView: true })).toMatchObject({
    ok: true, answer: {
      readings: [{ citations: [1, 2] }, { kind: "view", citations: [2, 1] }],
      citations: [{ original: { quote: citation.quote } }, { original: { quote: second.quote } }],
    },
  });
});

it("checks each view excerpt and its translation before reusing a citation number", () => {
  const supplied = { ...materials, sources: [...materials.sources, { ...materials.sources[0], id: "e-2-body" }] };
  for (const [cited, reason] of [
    [{ ...citation, sourceId: "e-2-body" }, "view_unsupported"],
    [{ ...citation, sourceId: "unknown" }, "unknown_source"],
    [{ ...citation, quote: "Invented passage." }, "quote_not_found"],
    [{ ...citation, translatedQuote: "別の訳" }, "translated_quote_not_found"],
  ] as const) {
    const raw = answer([reading, { ...view, citations: [cited] }]);
    expect(verifyNushiAnswerResult(raw, supplied, "public-reply", { allowView: true })).toMatchObject({ ok: false, reason });
  }
  const untranslated = { ...materials, sources: [{ ...materials.sources[0], translation: undefined }] };
  const raw = answer([{ ...reading, citations: [{ sourceId: citation.sourceId, quote: citation.quote }] }, view]);
  expect(verifyQuestionAnswerResult(raw, untranslated, { allowView: true })).toMatchObject({ ok: false, reason: "unexpected_translation" });
});

it("keeps person referrals empty and limits questions by destination", () => {
  for (const surface of ["public-reply", "chat", "private", "workshop"] as const) {
    const verify = (questions: string[]) => verifyQuestionAnswerResult(answer([reading], { questions }), materials, { surface });
    expect(verifyQuestionAnswerResult(answer([reading], { askPerson: true }), materials, { surface }).ok).toBe(false);
    if (surface === "chat" || surface === "public-reply") {
      expect(verify([])).toMatchObject({ ok: false, reason: "extra_field" });
      expect(verifyNushiAnswerResult(answer([reading], { questions: [] }), materials, surface).ok).toBe(false);
    } else {
      const questions = Array(surface === "private" ? 1 : 3).fill("x".repeat(200));
      expect(verify(questions).ok).toBe(true);
      expect(verify([...questions, "One more?"]).ok).toBe(false);
      expect(verify(["x".repeat(201)]).ok).toBe(false);
      for (const text of ["＠writer", "https://example.org"]) expect(verify([text])).toMatchObject({ ok: false, reason: "unexpected_url" });
    }
  }
  const empty = answer([], { status: "not_confirmed", questions: ["Which period?"] });
  expect(verifyQuestionAnswerResult(empty, { ...materials, sources: [] }, { workshop: true }).ok).toBe(true);
});
