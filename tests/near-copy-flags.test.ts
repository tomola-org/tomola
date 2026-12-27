import { quietLogger as quiet } from "./helpers/logger";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "~/lib/db/client.server";
import { jobs, translations } from "~/lib/db/schema";
import { createTopic } from "~/lib/entries.server";
import { listFlaggedTranslations } from "~/lib/flagged-translations.server";
import { pickTranslation } from "~/lib/display";
import { createTranslationHandlers } from "~/lib/jobs/translation-jobs.server";
import { runDueJobs } from "~/lib/jobs/queue.server";
import { inspectTranslation } from "~/lib/llm/translation-inspect.core.server";
import { BudgetPausedError, LlmError } from "~/lib/llm/errors.server";
import { translateChecked } from "~/lib/llm/translate.server";
import { PROMPT_VERSION } from "~/lib/llm/prompt.server";
import type { TranslationEngine, TranslationRequest } from "~/lib/llm/types";
import { leakedReasoning } from "./helpers/translation-leak";
import { requeueTranslations } from "~/lib/translations-requeue.server";
import { addMember, createTestDb } from "./helpers/db";

// A near-copy flag (untranslated_script, untranslated_similar) can be a wrong call, so the translation stays visible with its machine-translation label, the flag is recorded and
// listed for the operators, and translations:requeue does not run the same result again unless it is asked to (--include-flagged). An exact copy still hides the translation.

const t0 = new Date("2026-10-05T00:00:00Z");

const BODY = "これは、四十字を超える、ごく普通の日本語の文章です。テストのために、少し長めに書いています。さらに、もう一文を足しておきます。";

// A real-looking engine (not "fake": the fake engine is exempt from the near-copy check) that returns whatever the test says.
function engineReturning(textFor: (req: TranslationRequest) => string): TranslationEngine {
  return {
    id: "gemini",
    model: "test-model",
    async translate(req) {
      return { text: textFor(req), model: "test-model", promptVersion: PROMPT_VERSION, inputTokens: 10, outputTokens: 10 };
    },
  };
}
// A real translation in the script of each target language (long enough to pass the length check against the Japanese body).
const SAMPLES: Record<string, string> = {
  en: "This is an ordinary Japanese text that is longer than forty characters, written a little long for the test, and one more sentence is added.",
  fr: "Ceci est un texte japonais ordinaire de plus de quarante caractères, écrit un peu long pour le test, avec une phrase de plus.",
  de: "Dies ist ein gewöhnlicher japanischer Text mit mehr als vierzig Zeichen, für den Test etwas länger geschrieben, mit einem weiteren Satz.",
  vi: "Đây là một đoạn văn tiếng Nhật bình thường dài hơn bốn mươi ký tự, được viết hơi dài cho bài kiểm tra, và thêm một câu nữa.",
  id: "Ini adalah teks bahasa Jepang biasa yang terdiri dari lebih dari empat puluh karakter, ditulis sedikit lebih panjang untuk pengujian, dengan satu kalimat tambahan.",
  es: "Este es un texto japonés corriente de más de cuarenta caracteres, algo más largo para la prueba, al que se añade una frase más.",
  "zh-Hans": "这是一段普通的日语文章，超过四十个字，为了测试而写得稍微长一些，另外再加上一句话。",
  "zh-Hant": "這是一段普通的日語文章，超過四十個字，為了測試而寫得稍微長一些，另外再加上一句話。",
  ko: "이것은 사십 자를 넘는 평범한 일본어 문장입니다. 테스트를 위해 조금 길게 썼습니다. 한 문장을 더 덧붙여 둡니다.",
  th: "นี่คือข้อความภาษาญี่ปุ่นทั่วไปที่ยาวกว่าสี่สิบตัวอักษร เขียนให้ยาวขึ้นเล็กน้อยเพื่อการทดสอบ และเพิ่มอีกหนึ่งประโยค",
};
const good = (req: { text: string; to: string }) => (req.text === BODY ? SAMPLES[req.to] : `[${req.to}] ${req.text}`);
const run = (db: Db, engine: TranslationEngine) =>
  runDueJobs(db, createTranslationHandlers({ llm: { engines: { primary: engine, secondary: null, judge: null }, env: {} } }), { now: t0, logger: quiet, limit: 1000 });

async function setup() {
  const db = await createTestDb();
  await addMember(db, "u1", "hana");
  const topic = await createTopic(db, "u1", { lang: "ja", title: "題", body: BODY });
  if (!topic.ok) throw new Error("topic failed");
  return { db, topicId: topic.id };
}
const bodyRow = async (db: Db, entryId: number, lang: string) => {
  const [row] = await db.select().from(translations).where(and(eq(translations.entryId, entryId), eq(translations.lang, lang), eq(translations.field, "body"), eq(translations.kind, "primary")));
  return row;
};

describe("a near-copy flag does not hide the translation", () => {
  it("saves the flag, keeps the translation shown, lists it, and requeue skips it unless --include-flagged", async () => {
    const { db, topicId } = await setup();
    // the body comes back almost unchanged in every language (one character differs)
    await run(db, engineReturning((req) => (req.text === BODY ? BODY.replace("四十字", "四十文字") : good(req))));
    const en = await bodyRow(db, topicId, "en");
    expect(en.flags.some((f) => f === "untranslated_script" || f === "untranslated_similar")).toBe(true);
    expect(en.flags).not.toContain("untranslated");
    // readers still get it, as a machine translation (a hidden flag would give null: "waiting for translation")
    expect(pickTranslation([en], en.sourceHash)).toMatchObject({ kind: "primary", text: en.text });
    // the operators' list shows it, with the flag
    const listed = await listFlaggedTranslations(db);
    expect(listed.length).toBeGreaterThanOrEqual(8);
    expect(listed.find((f) => f.lang === "en" && f.field === "body")).toMatchObject({ entryId: topicId, kind: "topic", threadId: topicId, flags: en.flags });
    // requeue leaves it alone, so the same result is not billed and flagged forever
    await db.update(jobs).set({ status: "done" });
    expect(await requeueTranslations(db)).toMatchObject({ translate: 0 });
    // --include-flagged queues the flagged ones, and the job translates them again even though the current row is usable
    const again = await requeueTranslations(db, { includeFlagged: true });
    expect(again.translate).toBeGreaterThanOrEqual(8);
    expect(await run(db, engineReturning(good))).toMatchObject({ failed: 0 });
    const fixed = await bodyRow(db, topicId, "en");
    expect(fixed.text).toBe(SAMPLES.en);
    expect(fixed.flags).toEqual([]);
    expect(await listFlaggedTranslations(db)).toHaveLength(0);
  });

  it("an exact copy still hides the translation, and requeue queues it again", async () => {
    const { db, topicId } = await setup();
    await run(db, engineReturning((req) => (req.text === BODY ? BODY : good(req))));
    const en = await bodyRow(db, topicId, "en");
    expect(en.flags).toEqual(["untranslated"]);
    expect(pickTranslation([en], en.sourceHash)).toBeNull();
    expect((await listFlaggedTranslations(db)).some((f) => f.lang === "en" && f.flags.includes("untranslated"))).toBe(true);
    await db.update(jobs).set({ status: "done" });
    expect((await requeueTranslations(db)).translate).toBeGreaterThanOrEqual(8);
  });

  it("does not list a translation of a hidden or edited-away version, and ignores other flags such as judged", async () => {
    const { db, topicId } = await setup();
    await run(db, engineReturning(good));
    expect(await listFlaggedTranslations(db)).toHaveLength(0);
    await db.update(translations).set({ flags: ["judged"] }).where(eq(translations.entryId, topicId));
    expect(await listFlaggedTranslations(db)).toHaveLength(0);
    await db.update(translations).set({ flags: ["structure_mismatch"], sourceHash: "an old version" }).where(and(eq(translations.entryId, topicId), eq(translations.lang, "en")));
    expect(await listFlaggedTranslations(db)).toHaveLength(0);
  });
});

describe("mixed scripts in translated body prose", () => {
  const req = { from: "ja", to: "en", field: "body", text: "窓を開けた。" } as const;
  const first = "I opened the 窓pane.";
  const clean = "I opened the window.";

  it.each([
    ["ja", "en", "It can be accelerated by投入ing computing resources."],
    ["ja", "ko", "AI 안전성에取り組는(→ 임하는) 입장에서"],
    ["zh-Hans", "es", "Una inversión投入"],
    ["zh-Hant", "fr", "投入énergie"],
    ["ja", "vi", "chữかな"],
    ["ja", "id", "[buku漢字](/ref)"],
  ] as const)("keeps %s to %s readable after a single retry", async (from, to, text) => {
    const result = await translateChecked(engineReturning(() => text), { from, to, field: "body", text: "投入する。" });
    expect(result).toMatchObject({ text, attempts: 2, flags: ["mixed_script"] });
    expect(pickTranslation([{ ...result, kind: "primary", sourceHash: "v" }], "v")?.text).toBe(text);
  });

  it("uses a clean retry and sends only bounded letter fragments around the first five boundaries", async () => {
    const words = ["abcdefghijkl森のなかの小屋", "湖blue", "café猫", "𠀀rose", "oak木", "花lily"];
    const requests: TranslationRequest[] = [];
    const result = await translateChecked(engineReturning(input => {
      requests.push(input);
      return input.retryNote ? clean : `Unrelated words! ${words[1]} / ${words.join(" / ")}? end.`;
    }), req);
    expect(result).toMatchObject({ text: clean, flags: [], attempts: 2, inputTokens: 20, outputTokens: 20 });
    expect(requests).toHaveLength(2);
    const note = requests[1].retryNote!;
    for (const fragment of ["ghijkl森のなかの小", ...words.slice(1, 5)]) expect(note).toContain(fragment);
    expect(note).not.toMatch(/fghijkl|小屋|花lily|Unrelated|[!?/]/);
  });

  it.each([
    ["mixed_script", "I unlocked the 窓frame."],
    ["link_mismatch", "I opened the [window](https://extra.example)."],
    ["structure_mismatch", "I opened\n\nthe window."],
    ["untranslated_script", BODY.replace("四十字", "四十文字")],
    ["output_leak", leakedReasoning],
  ])("keeps the first translation when the retry has %s", async (flag, second) => {
    const source = flag === "untranslated_script" ? { ...req, text: BODY } : req;
    const readable = flag === "untranslated_script" ? SAMPLES.en + " " + first : first;
    expect(inspectTranslation(source, second, "gemini").flags).toContain(flag);
    const result = await translateChecked(engineReturning(input => input.retryNote ? second : readable), source);
    expect(result).toMatchObject({
      text: readable, flags: ["mixed_script"], attempts: 2, inputTokens: 20, outputTokens: 20,
      leakDetections: flag === "output_leak" ? 1 : 0,
    });
  });

  it.each([
    [new LlmError("refusal", "Declined", { inputTokens: 7, outputTokens: 4, thoughtTokens: 2 }), 2, 17, 14],
    [new Error("Connection lost"), 2, 10, 10],
    [new DOMException("Deadline exceeded", "TimeoutError"), 2, 10, 10],
    [new DOMException("The provider client timed out", "AbortError"), 2, 10, 10],
    [new BudgetPausedError("stopped", t0, "primary"), 1, 10, 10],
  ] as const)("keeps the first result and counts known usage on %s", async (error, attempts, inputTokens, outputTokens) => {
    const engine = engineReturning(input => {
      if (input.retryNote) throw error;
      return first;
    });
    const result = await translateChecked(engine, req);
    expect(result).toMatchObject({ text: first, flags: ["mixed_script"], attempts, inputTokens, outputTokens });
    if (error instanceof LlmError) expect(result.thoughtTokens).toBe(2);
  });

  it("propagates cancellation during a mixed-script retry", async () => {
    const controller = new AbortController();
    const reason = new Error("Worker stopping");
    await expect(translateChecked(engineReturning(input => {
      if (input.retryNote) {
        controller.abort(reason);
        throw new DOMException("Cancelled", "AbortError");
      }
      return first;
    }), req, { signal: controller.signal })).rejects.toBe(reason);
  });

  it("combines notes and retains the usual retry policy for another first-pass problem", async () => {
    const both = first + "\n\nA breeze came in.";
    const second = "A 窓frame opened.";
    const notes = inspectTranslation(req, both, "gemini").notes;
    expect(notes).toHaveLength(2);
    let sent: string | undefined;
    const result = await translateChecked(engineReturning(input => {
      sent = input.retryNote;
      return sent ? second : both;
    }), req);
    for (const note of notes) expect(sent).toContain(note);
    expect(result).toMatchObject({ text: second, flags: ["mixed_script"], attempts: 2 });
  });

  it("does not retry a mixed name present in normalized source prose", async () => {
    const call = vi.fn(() => "The exhibition is at 青葉Hall.");
    const result = await translateChecked(engineReturning(call), { ...req, text: "青葉Ｈａｌｌで展示します。" });
    expect(call).toHaveBeenCalledTimes(1);
    expect(result.flags).toEqual([]);
  });

  it.each([
    "Watch NHKスペシャル.", "Say 投入 here.", "Say「投入」here.", "Say・投入 (原語).",
    "Try `by投入ing`.", "Read $by投入ing$.", "Read\n\n$$\nby投入ing\n$$",
    "Read\n\n```\nby投入ing\n```", "Read\n\n    by投入ing",
    "See https://example.org/by投入ing", "See <https://example.org/by投入ing>",
    "See [here](https://example.org/by投入ing)", "See [here][s]\n\n[s]: /by投入ing",
    "See this.[^1]\n\n[^1]: by投入ing", "Read ![by投入ing](/image.png)",
  ])("ignores preserved names, separated words and non-prose in %s", output => {
    const text = "今日はNHKスペシャルを見る。 $x$";
    expect(inspectTranslation({ text, from: "ja", to: "en", field: "body" }, output, "fake").flags).not.toContain("mixed_script");
  });

  it.each([
    ["[NHK](/program)スペシャルを見る。", "Watch NHKスペシャル."],
    ["**NHK**スペシャルを見る。", "Watch NHKスペシャル."],
    ["ＮＨＫスペシャルを見る。", "Watch NHKスペシャル."],
    ["NHKスペシャルを見る。", "Watch ＮＨＫｽﾍﾟｼｬﾙ."],
    ["番組を見る。[^1]\n\n[^1]: [ＮＨＫ](/show)スペシャル", "Watch NHKスペシャル."],
  ])("compares normalized prose including names from source notes: %s", (text, output) => {
    expect(inspectTranslation({ text, from: "ja", to: "en", field: "body" }, output, "fake").flags).not.toContain("mixed_script");
  });

  it.each(["`by投入ing`", "$by投入ing$", "[資料](/by投入ing)", "https://example.org/by投入ing"])(
    "does not exempt a word found only outside source prose: %s", text => {
      const result = inspectTranslation({ text, from: "ja", to: "en", field: "body" }, "Start by投入ing resources.", "fake");
      expect(result.flags).toContain("mixed_script");
    },
  );

  it("checks the entire joined word, only for eligible body translations", () => {
    const req = { from: "ja", to: "en", text: "NHKスペシャルを見る。" } as const;
    const output = "Watch NHKスペシャルtoday.";
    expect(inspectTranslation(req, output, "fake")).toMatchObject({ flags: ["mixed_script"], notes: [expect.any(String)] });
    for (const mode of [{ field: "title" }, { chat: { context: [] as string[] } }, { invitationNote: true }, { village: "name" },
      { nushiReading: true }, { from: "fr" }, { to: "zh-Hans" }, { to: "zh-Hant" }, { to: "th" }, { to: "ko" }] as const) {
      expect(inspectTranslation({ ...req, ...mode }, output, "fake").flags).not.toContain("mixed_script");
    }
    expect(inspectTranslation({ ...req, figure: true, text: '["説明"]' }, JSON.stringify([output]), "fake").flags).not.toContain("mixed_script");
  });

  it("stores the first readable body after a rejected retry and lists it without default requeue", async () => {
    const { db, topicId } = await setup();
    const text = SAMPLES.en + " Try投入ing.";
    let calls = 0;
    await run(db, engineReturning(input => {
      if (input.text !== BODY || input.to !== "en") return good(input);
      calls++;
      return input.retryNote ? SAMPLES.en + " https://extra.example" : text;
    }));
    expect(calls).toBe(2);
    const row = await bodyRow(db, topicId, "en");
    expect(pickTranslation([row], row.sourceHash)).toMatchObject({ text, kind: "primary" });
    expect(await listFlaggedTranslations(db)).toMatchObject([{ entryId: topicId, lang: "en", field: "body", flags: ["mixed_script"] }]);
    await db.update(jobs).set({ status: "done" });
    expect(await requeueTranslations(db)).toMatchObject({ translate: 0 });
  });
});
