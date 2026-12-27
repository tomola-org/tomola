import { and, eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "~/lib/db/client.server";
import { drafts, draftTranslationRetryUses, draftTranslations, entries, jobs, llmUsage, profiles, rateLimits, translationReports, translationRevisions, translations, user } from "~/lib/db/schema";
import { createDraft, deleteDraft, publishDraft, updateDraft } from "~/lib/drafts.server";
import { changeDraftTranslationReport } from "~/lib/draft-translation-reports.server";
import { createTranslationReport, withinRetryCaps } from "~/lib/translation-reports.server";
import { draftTranslationProgress, draftTranslationResetAt, draftTranslationStatus, requestDraftTranslation, updateDraftTranslationTerm } from "~/lib/draft-translations.server";
import { createTopic, editEntry } from "~/lib/entries.server";
import { postTranslationTermsFor } from "~/lib/translation-terms.server";
import { createTranslationHandlers } from "~/lib/jobs/translation-jobs.server";
import { runDueJobs } from "~/lib/jobs/queue.server";
import { createFakeEngine } from "~/lib/llm/engines/fake.server";
import { LlmError } from "~/lib/llm/errors.server";
import { costMicro } from "~/lib/llm/pricing.server";
import { FLAG_PROVISIONAL_TITLE, FLAG_RETRIED_AFTER_REPORT } from "~/lib/llm/flags";
import type { LlmEnv, TranslationEngine, TranslationRequest } from "~/lib/llm/types";
import { hitMemberLimit, MEMBER_RATE_LIMITS } from "~/lib/rate-limit.server";
import { addMember, createTestDb } from "./helpers/db";
import { quietLogger as logger } from "./helpers/logger";
import { setupRouteHarness } from "./helpers/route-harness";
import { EXCLUDED_RESIDENCE_COUNTRIES } from "./helpers/operator";

const env = { DRAFT_TRANSLATION_PREVIEW: "1", TRANSLATION_PRIMARY: "fake", ENABLED_LANGS: "ja,en,fr,ko" };
const now = new Date("2031-01-01T00:05:00Z");
const source = { kind: "topic", title: "A title", body: "A private draft about a fern.", lang: "en" } as const;
const work = (db: Db) => db.select().from(jobs).where(eq(jobs.kind, "translate_draft"));

async function setup(input: Parameters<typeof draft>[1] = source, dbOptions?: Parameters<typeof createTestDb>[0]) {
  const db = await createTestDb(dbOptions);
  await addMember(db, "author", "author");
  await addMember(db, "other", "other");
  return { db, id: await draft(db, input) };
}

async function draft(db: Db, input: { kind: "topic"; title?: string; body: string; lang: string } = source) {
  const result = await createDraft(db, "author", input, { now });
  if (!result.ok) throw new Error(result.error);
  return result.id;
}

async function status(db: Db, id: number, lang: "fr" | "ja" = "fr") {
  const [row] = await db.select().from(drafts).where(eq(drafts.id, id));
  return draftTranslationStatus(db, row, lang);
}

const request = (db: Db, id: number, lang = "fr", override: LlmEnv = env, at = now) =>
  requestDraftTranslation(db, "author", id, lang, { env: override, now: at });

function run(db: Db, translate?: TranslationEngine["translate"], override: LlmEnv = env) {
  const fake = createFakeEngine();
  const { translate_draft } = createTranslationHandlers({ llm: { engines: { primary: { ...fake, translate: translate ?? fake.translate }, secondary: null, judge: null }, env: override } });
  return runDueJobs(db, { translate_draft }, { now, limit: 10, logger });
}

afterEach(() => vi.unstubAllEnvs());

describe("draft translations", () => {
  it("keeps status reads free of writes, deduplicates requests and carries both fields with their metadata", async () => {
    const { db, id } = await setup();
    expect((await status(db, id)).state).toBe("missing");
    expect(await work(db)).toHaveLength(0);
    expect(await db.select().from(rateLimits)).toHaveLength(0);
    expect(await requestDraftTranslation(db, "other", id, "fr", { env, now })).toEqual({ status: "not_found" });
    expect(await request(db, id + 100)).toEqual({ status: "not_found" });
    for (const lang of ["en", "es"]) expect(await request(db, id, lang)).toEqual({ status: "invalid_language" });
    expect(await request(db, id)).toEqual({ status: "queued" });
    expect(await request(db, id)).toEqual({ status: "queued" });
    expect(await work(db)).toHaveLength(1);
    expect(JSON.stringify(await work(db))).not.toContain(source.body);
    const calls: TranslationRequest[] = [];
    const fake = createFakeEngine();
    expect(await run(db, req => { calls.push(req); return fake.translate(req); })).toMatchObject({ done: 1 });
    expect(calls.map(call => call.field)).toEqual(["body", "title"]);
    expect(calls[1].titleBodyContext).toContain("[fr]");
    expect(JSON.stringify(await work(db))).not.toContain(source.body);
    expect(await db.select().from(llmUsage)).toEqual([expect.objectContaining({ reserved: false, purpose: "translate" }), expect.objectContaining({ reserved: false, purpose: "translate" })]);
    const preview = await status(db, id);
    expect(preview).toMatchObject({ state: "current", canCarry: true });
    expect(await request(db, id, "fr", { ...env, LLM_MONTHLY_BUDGET_USD: "0" })).toEqual({ status: "ready" });
    await db.update(draftTranslations).set({ model: "previous-model", glossaryVersion: "previous-glossary", promptVersion: "previous-prompt" }).where(eq(draftTranslations.draftId, id));
    const published = await publishDraft(db, "author", id, { now });
    if (!published.ok) throw new Error(published.error);
    const rows = await db.select().from(translations).where(and(eq(translations.entryId, published.id), eq(translations.lang, "fr")));
    expect(rows.map(row => row.text).sort()).toEqual([preview.current!.body.text, preview.current!.title!.text].sort());
    for (const row of rows) {
      expect(row).toMatchObject({ model: "previous-model", glossaryVersion: "previous-glossary", promptVersion: "previous-prompt", firstSeenAt: null, kind: "primary" });
      expect(row.flags).not.toContain(FLAG_PROVISIONAL_TITLE);
    }
    expect(await db.select().from(draftTranslations)).toHaveLength(0);
    const queued = await db.select().from(jobs).where(inArray(jobs.kind, ["translate_title", "translate_entry"]));
    expect(queued.some(job => (job.payload as { lang: string }).lang === "fr")).toBe(false);
  });

  it("skips a changed source at startup and saves a translation of an edit in progress as older", async () => {
    const { db, id } = await setup();
    const changed = { ...source, body: "A new paragraph on the fern." };
    await request(db, id);
    await updateDraft(db, "author", id, changed);
    const fake = createFakeEngine();
    const spy = vi.fn(fake.translate);
    await run(db, spy);
    expect(spy).not.toHaveBeenCalled();
    expect(await db.select().from(draftTranslations)).toHaveLength(0);
    await request(db, id);
    await run(db, async req => {
      if (req.field === "body") await updateDraft(db, "author", id, source);
      return fake.translate(req);
    });
    expect(await status(db, id)).toMatchObject({ state: "older", canCarry: false, older: { body: { text: expect.stringContaining(changed.body) } } });
    const published = await publishDraft(db, "author", id, { now });
    expect(published.ok).toBe(true);
    expect(await db.select().from(translations)).toHaveLength(0);
  });

  it.each(["deletion", "publication", "withdrawal"])("leaves no saved translation when %s wins during the model call", async mode => {
    const { db, id } = await setup();
    await request(db, id);
    const fake = createFakeEngine();
    await run(db, async req => {
      if (req.field === "body") {
        if (mode === "deletion") await deleteDraft(db, "author", id);
        else if (mode === "publication") expect((await publishDraft(db, "author", id, { now })).ok).toBe(true);
        else await db.delete(user).where(eq(user.id, "author"));
      }
      return fake.translate(req);
    });
    expect(await db.select().from(draftTranslations)).toHaveLength(0);
    expect(await db.select().from(translations)).toHaveLength(0);
  });

  it("does not carry translations with missing fields, changed response targets or hidden output", async () => {
    const { db, id } = await setup();
    await request(db, id);
    await request(db, id, "ja");
    await request(db, id, "ko");
    await run(db);
    await db.delete(draftTranslations).where(and(eq(draftTranslations.lang, "fr"), eq(draftTranslations.field, "title")));
    await db.update(draftTranslations).set({ responseTo: 123 }).where(eq(draftTranslations.lang, "ja"));
    await db.update(draftTranslations).set({ flags: ["untranslated"] }).where(eq(draftTranslations.lang, "ko"));
    expect((await publishDraft(db, "author", id, { now })).ok).toBe(true);
    expect(await db.select().from(translations)).toHaveLength(0);
    expect(await db.select().from(entries)).toHaveLength(1);
  });

  it("limits actual job inserts to five per hour and fifteen per day", async () => {
    const { db, id } = await setup();
    expect(await draftTranslationResetAt(db, "author", now)).toBeUndefined();
    for (let hour = 0; hour < 4; hour++) {
      const at = new Date(now.getTime() + hour * 3600_000);
      for (let n = 0; n < 6; n++) {
        await updateDraft(db, "author", id, { ...source, body: `A distinct draft ${hour}-${n}` });
        const result = await request(db, id, "fr", env, at);
        if (n < 5 && hour < 3) expect(result.status).toBe("queued");
        else expect(result).toMatchObject({ status: "limited", resetAt: hour >= 2 ? "2031-01-02T00:00:00.000Z" : `2031-01-01T0${hour + 1}:00:00.000Z` });
      }
      expect(await draftTranslationResetAt(db, "author", at)).toEqual(hour >= 2 ? "2031-01-02T00:00:00.000Z" : `2031-01-01T0${hour + 1}:00:00.000Z`);
    }
    expect(await draftTranslationResetAt(db, "author", new Date("2031-01-02T00:00:00Z"))).toBeUndefined();
    expect(await work(db)).toHaveLength(15);
  });

  it.each([0, 800_000, 1_000_000])("rejects budget-limited requests and rechecks the budget before calling the model (%s microdollars used)", async used => {
    const { db, id } = await setup();
    await request(db, id, "ja");
    await db.insert(llmUsage).values({ engine: "fake", model: "fake-1", purpose: "translate", costUsdMicro: used, createdAt: now });
    const limited = { ...env, LLM_MONTHLY_BUDGET_USD: used ? "1" : "0" };
    expect(await request(db, id, "fr", limited)).toEqual({ status: "budget" });
    const spy = vi.fn(createFakeEngine().translate);
    await run(db, spy, limited);
    expect(spy).not.toHaveBeenCalled();
    expect(await status(db, id, "ja")).toMatchObject({ state: "budget" });
    expect(await work(db)).toHaveLength(1);
  });

  it("refuses a reply draft and a topic estimate that would cross the normal budget boundary", async () => {
    const { db, id } = await setup();
    const post = await createTopic(db, "author", source);
    if (!post.ok) throw new Error(post.error);
    const reply = await createDraft(db, "author", { kind: "reply", threadId: post.id, lang: "en", body: "A reply draft." });
    if (!reply.ok) throw new Error(reply.error);
    expect(await request(db, reply.id)).toEqual({ status: "not_found" });
    const primary = { ...createFakeEngine(), id: "gemini" as const, model: "gemini-3.6-flash" };
    await db.insert(llmUsage).values({ engine: "fake", model: "fake-1", purpose: "translate", costUsdMicro: 799_999, createdAt: now });
    expect(await requestDraftTranslation(db, "author", id, "fr", {
      env: { ...env, LLM_MONTHLY_BUDGET_USD: "1" }, engines: { primary, secondary: null, judge: null }, now,
    })).toEqual({ status: "budget" });
    expect(await work(db)).toHaveLength(0);
    expect(await db.select().from(rateLimits)).toHaveLength(0);
  });

  it("reserves a mixed-script retry and keeps the first preview private and readable after refusal", async () => {
    const body = "森の入り口で待つ。";
    const { db, id } = await setup({ kind: "topic", lang: "ja", body });
    const first = "Attendre à l’entrée de la 森forêt.";
    const model = "gemini-3.8-flash";
    let held = 0, initial = 0;
    const translate = vi.fn(async (input: TranslationRequest) => {
      if (input.retryNote) throw new LlmError("refusal", input.retryNote, { inputTokens: 12, outputTokens: 2 });
      const rows = await db.select().from(llmUsage).where(eq(llmUsage.reserved, true));
      held = rows.find(row => row.engine === "draft-translation-hold")!.costUsdMicro;
      initial = rows.find(row => row.engine === "gemini")!.costUsdMicro;
      return { text: first, model, promptVersion: "fixture", inputTokens: 10, outputTokens: 6 };
    });
    const primary = { id: "gemini" as const, model, translate };
    const llm = { env, engines: { primary, secondary: null, judge: null } };
    expect(await requestDraftTranslation(db, "author", id, "fr", { ...llm, now })).toEqual({ status: "queued" });
    const { translate_draft } = createTranslationHandlers({ llm });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await runDueJobs(db, { translate_draft }, { now, logger })).toMatchObject({ done: 1 });
      expect(translate).toHaveBeenCalledTimes(2);
      expect(translate.mock.calls[1][0].retryNote).toContain("森forêt");
      expect(held).toBeGreaterThan(initial);
      expect(await status(db, id)).toMatchObject({ state: "current", current: { body: { text: first, flags: ["mixed_script"] } } });
      expect(JSON.stringify([await work(db), warn.mock.calls])).not.toMatch(/森の入り口|森forêt/);
      expect(await db.select().from(llmUsage)).toMatchObject([{ reserved: false }, { reserved: false }]);
    } finally {
      warn.mockRestore();
    }
  });

  it("bills only the two provider calls when a draft body takes eleven minutes", async () => {
    const { db, id } = await setup();
    let at = now;
    const fake = createFakeEngine();
    const model = "gemini-3.8-flash";
    const translate = vi.fn(async (req: TranslationRequest) => {
      if (req.field === "body") at = new Date(now.getTime() + 11 * 60_000);
      const text = req.field === "body" ? "Cette fougère pousse ici." : "La fougère";
      return { ...await fake.translate(req), text, model, inputTokens: 10, outputTokens: 4 };
    });
    const primary = { id: "gemini" as const, model, translate };
    const llm = { env, engines: { primary, secondary: null, judge: null }, clock: () => at };
    expect(await requestDraftTranslation(db, "author", id, "fr", { ...llm, now })).toEqual({ status: "queued" });
    const { translate_draft } = createTranslationHandlers({ llm });
    expect(await runDueJobs(db, { translate_draft }, { now, limit: 1, logger })).toMatchObject({ done: 1 });
    expect(translate.mock.calls.map(([req]) => req.field)).toEqual(["body", "title"]);
    const actual = { engine: primary.id, reserved: false, costUsdMicro: costMicro(primary.id, model, 10, 4, env) };
    expect(await db.select().from(llmUsage)).toMatchObject([actual, actual]);
  });

  it("leaves queued work inert while the feature or target language is off", async () => {
    const { db, id } = await setup();
    await request(db, id);
    await request(db, id, "ja");
    const spy = vi.fn(createFakeEngine().translate);
    await run(db, spy, { ...env, ENABLED_LANGS: "en" });
    await updateDraft(db, "author", id, { ...source, body: "Changed" });
    await request(db, id);
    await run(db, spy, { ...env, DRAFT_TRANSLATION_PREVIEW: "0" });
    expect(spy).not.toHaveBeenCalled();
    expect(await db.select().from(draftTranslations)).toHaveLength(0);
  });
});

describe("draft preview translation POSTs", () => {
  it("uses the same writer denials as publication and published reports", async () => {
    const h = await setupRouteHarness();
    vi.stubEnv("DRAFT_TRANSLATION_PREVIEW", "1");
    try {
      const author = await h.signIn("author", { homeArea: "en" });
      const post = await createTopic(h.db, author, source);
      const draft = await createDraft(h.db, author, source);
      if (!post.ok || !draft.ok) throw new Error("Fixture creation failed");
      const preview = `/drafts/${draft.id}/preview`;
      const draftRoute = await import("~/routes/draft-preview");
      const topicRoute = await import("~/routes/topic");
      const submit = (action: typeof draftRoute.action | typeof topicRoute.action, path: string, id: number, form: Record<string, string>, headers?: Record<string, string>) =>
        h.outcome(() => action(h.args(h.request(path, { as: "author", form, headers }), { id: String(id) })));

      expect(await submit(draftRoute.action, `${preview}?translation=fr&translationAction=request`, draft.id, {},
        { origin: "https://outside.example.test" })).toMatchObject({ status: 403 });

      for (const [restriction, location] of [
        [{ suspendedUntil: new Date("2099-01-01") }, "/suspended"],
        [{ suspendedUntil: null, residenceCountry: EXCLUDED_RESIDENCE_COUNTRIES[0] }, "/onboarding"],
      ] as const) {
        await h.db.update(profiles).set(restriction).where(eq(profiles.userId, author));
        const denied = { status: 302, location };
        expect(await submit(draftRoute.action, preview, draft.id, { intent: "publish" })).toMatchObject(denied);
        expect(await submit(topicRoute.action, `/t/${post.id}`, post.id, { intent: "report", lang: "fr", field: "body" })).toMatchObject(denied);
        for (const [action, form] of [
          ["request", {}],
          ["set-term", { source: "fern", term: "fougère" }],
          ["remove-term", { source: "fern" }],
          ["report", { intent: "report", field: "body" }],
          ["report", { intent: "withdraw", field: "body", reportId: "1" }],
        ] as const) {
          expect(await submit(draftRoute.action, `${preview}?translation=fr&translationAction=${action}`, draft.id, form)).toMatchObject(denied);
        }
      }
      expect(await work(h.db)).toHaveLength(0);
    } finally {
      h.restore();
    }
  });
});

describe("author terms on drafts", () => {
  const set = (db: Db, id: number, source: string, translation: string | null, target = "fr", expected: string | null = null) =>
    updateDraftTranslationTerm(db, "author", id, target, { source, translation, expected }, { env, now });
  const saved = async (db: Db, id: number) => (await db.select().from(drafts).where(eq(drafts.id, id)))[0];

  it("rejects invalid terms and combines the per-language limit with body declarations", async () => {
    const declared = Array.from({ length: 8 }, (_, i) => `Tree ${i} (French: arbre ${i}).`).join("\n\n");
    const { db, id } = await setup({ ...source, body: source.body + "\n\n" + declared });
    for (const invalid of ["", "word\nother", "word\u0085other", "word\u2066other", "[link](https://example.test)", "![image](file)", "<span>", "`code`", "@author", "https://example.test"]) {
      expect(await set(db, id, "fern", invalid), invalid).toEqual({ status: "invalid_term" });
    }
    expect(await set(db, id, "f".repeat(101), "fougère")).toEqual({ status: "term_too_long" });
    expect(await set(db, id, "fern", "f".repeat(121))).toEqual({ status: "term_too_long" });
    expect(await set(db, id, "missing", "fougère")).toEqual({ status: "term_absent" });
    expect(await set(db, id, "fern", "fougère")).toEqual({ status: "term_limit" });
    expect(await set(db, id, "fern", "fern", "en")).toEqual({ status: "not_found" });
    expect(await set(db, id, "fern", "helecho", "es")).toEqual({ status: "not_found" });
    expect(await saved(db, id)).toMatchObject({ version: 1, translationTerms: null });
  });

  it("preserves insertion order, increments the draft version, and changes only the selected language's fingerprint", async () => {
    const { db, id } = await setup();
    expect(await set(db, id, " fern ", " fougère ")).toEqual({ status: "saved" });
    expect(await set(db, id, "fern", "シダ", "ja")).toEqual({ status: "saved" });
    await request(db, id);
    await request(db, id, "ja");
    const requests: TranslationRequest[] = [];
    const fake = createFakeEngine();
    await run(db, req => { requests.push(req); return fake.translate(req); });
    expect(requests.filter(req => req.to === "fr").map(req => req.terminology?.author)).toEqual([["fern (French: fougère)"], ["fern (French: fougère)"]]);
    expect(requests.filter(req => req.to === "ja").map(req => req.terminology?.author)).toEqual([["fern (Japanese: シダ)"], ["fern (Japanese: シダ)"]]);
    expect(await saved(db, id)).toMatchObject({ version: 3 });
    expect(await set(db, id, "fern", "fougère commune", "fr", "fougère")).toEqual({ status: "saved" });
    expect((await status(db, id)).state).toBe("older");
    expect((await status(db, id, "ja")).state).toBe("current");
    expect(await work(db)).toHaveLength(2);
    expect(await set(db, id, "\tfern ", " fougère\t", "fr", "fougère commune")).toEqual({ status: "saved" });
    expect((await status(db, id)).state).toBe("current");
    expect(await saved(db, id)).toMatchObject({ version: 5, translationTerms: [
      { lang: "fr", source: "fern", translation: "fougère" }, { lang: "ja", source: "fern", translation: "シダ" },
    ] });
    await updateDraft(db, "author", id, { ...source, body: "The fern stands under a different window." });
    await request(db, id);
    await run(db);
    expect((await status(db, id)).state).toBe("current");
    const published = await publishDraft(db, "author", id, { now });
    if (!published.ok) throw new Error(published.error);
    const [entry] = await db.select().from(entries).where(eq(entries.id, published.id));
    expect(entry.translationTerms).toHaveLength(2);
    expect(await db.select().from(translations).where(and(eq(translations.entryId, entry.id), eq(translations.lang, "fr")))).toHaveLength(2);
    expect((await postTranslationTermsFor(db, entry, "ja")).terminology?.author).toEqual(["fern (Japanese: シダ)"]);
    expect(await editEntry(db, "author", entry.id, { ...source, body: "The fern is growing." })).toMatchObject({ ok: true });
    expect((await db.select().from(entries).where(eq(entries.id, entry.id)))[0].translationTerms).toEqual(entry.translationTerms);
  });

  it("uses NFC for matching and retains inactive terms until the author removes them", async () => {
    const { db, id } = await setup({ ...source, title: "A cafe\u0301" });
    expect(await set(db, id, "café", "café")).toEqual({ status: "saved" });
    expect((await postTranslationTermsFor(db, await saved(db, id), "fr")).terminology?.author).toEqual(["café (French: café)"]);
    await updateDraft(db, "author", id, { ...source, title: "A restaurant" });
    const missing = await saved(db, id);
    expect(missing.translationTerms).toEqual([{ lang: "fr", source: "café", translation: "café" }]);
    expect((await postTranslationTermsFor(db, missing, "fr")).terminology).toBeUndefined();
    expect(await set(db, id, "café", null, "fr", "café")).toEqual({ status: "saved" });
    expect((await saved(db, id)).translationTerms).toBeNull();
  });

  it("protects the term seen by each tab while allowing changes to other terms and languages", async () => {
    const { db, id } = await setup({ ...source, body: "A fern beside a café." });
    expect(await set(db, id, "café", "café")).toEqual({ status: "saved" });
    expect(await set(db, id, "café", "bistrot", "fr", "café")).toEqual({ status: "saved" });
    const staleSource = " cafe\u0301 ";
    for (const translation of [null, "établissement"]) {
      expect(await set(db, id, staleSource, translation, "fr", "café")).toEqual({ status: "term_conflict" });
    }
    expect(await set(db, id, "café", "établissement")).toEqual({ status: "term_conflict" });
    expect(await updateDraftTranslationTerm(db, "author", id, "fr", { source: "café", translation: null, expected: undefined }, { env, now }))
      .toEqual({ status: "term_conflict" });
    expect(await set(db, id, "fern", "fougère")).toEqual({ status: "saved" });
    expect(await set(db, id, "café", "喫茶店", "ja")).toEqual({ status: "saved" });
    expect((await saved(db, id)).translationTerms).toHaveLength(3);
    expect(await set(db, id, staleSource, null, "fr", "bistrot")).toEqual({ status: "saved" });
    expect(await set(db, id, "café", "établissement", "fr", "bistrot")).toEqual({ status: "term_conflict" });
    expect((await saved(db, id)).translationTerms).toEqual([
      { lang: "fr", source: "fern", translation: "fougère" }, { lang: "ja", source: "café", translation: "喫茶店" },
    ]);
  });

  it("does not let an older job replace the newer generation after terms change back", async () => {
    const { db, id } = await setup();
    const fake = createFakeEngine();
    await set(db, id, "fern", "A");
    await request(db, id);
    let resume!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const running = new Promise<void>(resolve => { started = resolve; });
    const slow = run(db, async req => {
      if (req.field === "body") { started(); await gate; }
      return fake.translate(req);
    });
    try {
      await running;
      await set(db, id, "fern", "B", "fr", "A");
      await request(db, id);
      await run(db);
      await set(db, id, "fern", "A", "fr", "B");
    } finally {
      resume();
      await slow;
    }
    const queued = await work(db);
    expect(await status(db, id)).toMatchObject({ state: "older", older: { body: { generation: Math.max(...queued.map(row => row.id)) } } });
  });
});


describe("reports on a draft translation", () => {
  const retryEnv = { ...env, TRANSLATION_RETRY_MODEL: "fake-retry" };
  const retry = createFakeEngine({ model: "fake-retry" });
  const opts = { env: retryEnv, now };
  const first = { intent: "report", field: "body", excerpt: "a mistaken term", note: "a private explanation", reportId: null } as const;

  function runRetry(db: Db, translate = retry.translate, override = retryEnv) {
    const { retranslate_draft_report } = createTranslationHandlers({ llm: {
      engines: { primary: createFakeEngine(), retry: { ...retry, translate }, secondary: null, judge: null }, env: override,
    } });
    return runDueJobs(db, { retranslate_draft_report }, { now, limit: 10, logger });
  }

  async function ready() {
    const { db, id } = await setup();
    await request(db, id);
    await run(db);
    return { db, id };
  }

  it("polls without translation or report bodies and carries eligible languages together", async () => {
    const queries: string[] = [];
    const { db, id } = await setup(source, { logger: { logQuery(query) { queries.push(query); } } });
    for (const lang of ["ja", "fr", "ko"]) await request(db, id, lang);
    await run(db);
    await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    await changeDraftTranslationReport(db, "author", id, "ja", first, { now, env: { ...env, TRANSLATION_RETRY_MODEL: "" } });
    queries.length = 0;
    expect(await draftTranslationProgress(db, id, "author", "fr")).toBe("pending");
    expect(await draftTranslationProgress(db, id, "author", "ja")).toBe("current");
    expect(await draftTranslationProgress(db, id, "other", "fr")).toBeNull();
    const progressReads = queries.filter(query => query.includes('from "draft_translations"') || query.includes('from "draft_translation_reports"'));
    expect(progressReads.join("\n")).not.toMatch(/"(text|excerpt|note|previous)"/);
    queries.length = 0;
    const published = await publishDraft(db, "author", id, { now });
    expect(published.ok).toBe(true);
    expect(queries.filter(query => query.startsWith("select") && query.includes('from "draft_translations"')).length).toBeLessThanOrEqual(1);
    expect(queries.filter(query => query.startsWith("select") && query.includes('from "draft_translation_reports"')).length).toBeLessThanOrEqual(1);
    expect((await db.select().from(translations)).map(row => row.lang).sort()).toEqual(["ja", "ja", "ko", "ko"]);
    expect(await db.select().from(translationReports)).toMatchObject([{ lang: "ja", status: "open" }]);
  });

  it("retries only the reported field, preserves its earlier text and spends a single published retry slot", async () => {
    const { db, id } = await ready();
    const initial = (await status(db, id)).current!;
    const result = await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    expect(result.id).toBeTruthy();
    expect((await status(db, id)).canCarry).toBe(false);
    const captured: TranslationRequest[] = [];
    await runRetry(db, req => { captured.push(req); return retry.translate(req); });
    expect(captured.map(req => req.field)).toEqual(["body"]);
    expect(JSON.stringify(captured)).not.toContain(first.note);
    expect(JSON.stringify(captured)).not.toContain(first.excerpt);
    const revised = await status(db, id);
    expect(revised.canCarry).toBe(true);
    expect(revised.reports[0]).toMatchObject({ state: "resolved", previous: { text: initial.body.text } });
    expect(revised.current!.title!.text).toBe(initial.title!.text);
    expect(revised.current!.body.flags).toContain(FLAG_RETRIED_AFTER_REPORT);
    expect(await db.select().from(llmUsage).where(eq(llmUsage.purpose, "retry"))).toHaveLength(1);
    const published = await publishDraft(db, "author", id, { now });
    if (!published.ok) throw new Error(published.error);
    expect(await db.select().from(translationRevisions)).toMatchObject([{ entryId: published.id, text: initial.body.text, reason: "report_retry" }]);
    expect(await db.select().from(translationReports)).toMatchObject([{ entryId: published.id, retrySlot: true, status: "resolved", outcome: "machine_retranslated" }]);
    expect(await db.select().from(draftTranslationRetryUses)).toHaveLength(0);
    expect(await db.transaction(tx => withinRetryCaps(tx, "author", now, { perMember: 2, total: 2 }))).toBe(true);
    expect(await db.transaction(tx => withinRetryCaps(tx, "author", now, { perMember: 1, total: 1 }))).toBe(false);
    expect(await createTranslationReport(db, "other", { entryId: published.id, lang: "fr", field: "body" }, { now, llm: opts })).toMatchObject({ route: "moderator" });
    expect(await db.select().from(jobs).where(eq(jobs.kind, "retranslate_after_report"))).toHaveLength(0);
  });

  it("keeps an unresolved report on a second report, without starting another retry", async () => {
    const { db, id } = await ready();
    await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    await runRetry(db);
    await changeDraftTranslationReport(db, "author", id, "fr", { ...first, note: "A second report" }, opts);
    const spy = vi.fn(retry.translate);
    await runRetry(db, spy);
    expect(spy).not.toHaveBeenCalled();
    expect((await status(db, id)).reports[0]).toMatchObject({ state: "open", failed: false });
    expect((await publishDraft(db, "author", id, { now })).ok).toBe(true);
    const open = await db.select().from(translationReports).where(eq(translationReports.status, "open"));
    expect(open).toMatchObject([{ reporterId: "author", note: "A second report", retrySlot: false, route: "moderator" }]);
    expect(await db.select().from(translationReports).where(eq(translationReports.status, "resolved"))).toMatchObject([{ note: first.note, excerpt: first.excerpt }]);
    expect(await db.select().from(translationRevisions)).toHaveLength(1);
  });

  it("keeps the spent slot without a correction when the same terms are translated again", async () => {
    const { db, id } = await setup();
    const spellings = ["fougère", "ptéridophyte", "fougère"];
    for (const [index, translation] of spellings.entries()) {
      expect(await updateDraftTranslationTerm(db, "author", id, "fr", { source: "fern", translation, expected: spellings[index - 1] ?? null }, opts)).toEqual({ status: "saved" });
      expect(await request(db, id)).toEqual({ status: "queued" });
      expect(await run(db)).toMatchObject({ done: 1 });
      if (index === 0) {
        await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
        await runRetry(db);
        expect((await status(db, id)).current!.body.flags).toContain(FLAG_RETRIED_AFTER_REPORT);
      }
    }
    const current = (await status(db, id)).current!.body;
    expect(current.flags).not.toContain(FLAG_RETRIED_AFTER_REPORT);
    const published = await publishDraft(db, "author", id, { now });
    if (!published.ok) throw new Error(published.error);
    expect(await db.select().from(translations).where(eq(translations.entryId, published.id)))
      .toContainEqual(expect.objectContaining({ field: "body", lang: "fr", text: current.text, flags: current.flags }));
    expect(await db.select().from(translationReports)).toMatchObject([
      { entryId: published.id, status: "resolved", retrySlot: true, outcome: null, correctedAt: null, note: "", excerpt: "" },
    ]);
    expect(await db.select().from(translationRevisions)).toHaveLength(0);
  });

  it("does not return a used slot when an unchanged report is withdrawn", async () => {
    const { db, id } = await ready();
    await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    await runRetry(db, createFakeEngine().translate);
    const { reports } = await status(db, id);
    expect(reports[0]).toMatchObject({ state: "open", failed: true });
    await hitMemberLimit(db, "translation-report", "author", now);
    const rateKey = eq(rateLimits.key, "member:translation-report:author");
    await db.update(rateLimits).set({ count: MEMBER_RATE_LIMITS["translation-report"].limit }).where(rateKey);
    expect(await changeDraftTranslationReport(db, "author", id, "fr", { ...first, intent: "withdraw", reportId: reports[0].id }, opts)).toMatchObject({ id: reports[0].id });
    expect(await db.select({ count: rateLimits.count }).from(rateLimits).where(rateKey)).toEqual([{ count: MEMBER_RATE_LIMITS["translation-report"].limit }]);
    const published = await publishDraft(db, "author", id, { now });
    if (!published.ok) throw new Error(published.error);
    expect(await db.select().from(translationReports)).toMatchObject([{ status: "resolved", retrySlot: true, note: "", excerpt: "" }]);
    expect(await db.select().from(translationRevisions)).toHaveLength(0);
    expect(await createTranslationReport(db, "other", { entryId: published.id, lang: "fr" }, { now, llm: opts })).toMatchObject({ route: "moderator" });
  });

  it.each([{ TRANSLATION_RETRY_MODEL: "" }, { TRANSLATION_RETRY_DAILY_MAX: "0" }, { LLM_MONTHLY_BUDGET_USD: "0" }])("retains the report without model work when retries are unavailable (%j)", async config => {
    const { db, id } = await ready();
    await changeDraftTranslationReport(db, "author", id, "fr", { ...first, field: "title" }, { now, env: { ...retryEnv, ...config } });
    const spy = vi.fn(retry.translate);
    await runRetry(db, spy);
    expect(spy).not.toHaveBeenCalled();
    expect((await status(db, id)).reports[0]).toMatchObject({ state: "open", retryUsedAt: null, failed: false });
    expect((await publishDraft(db, "author", id, { now })).ok).toBe(true);
    expect(await db.select().from(translationReports)).toMatchObject([{ field: "title", status: "open", route: "moderator", note: first.note }]);
  });

  it("counts publication and draft retries together, including a deleted draft", async () => {
    const { db, id } = await ready();
    const second = await draft(db);
    await request(db, second);
    await run(db);
    await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    await deleteDraft(db, "author", id);
    expect(await db.select().from(draftTranslationRetryUses)).toHaveLength(1);
    await changeDraftTranslationReport(db, "author", second, "fr", first, { now, env: { ...retryEnv, TRANSLATION_RETRY_MEMBER_DAILY_MAX: "1" } });
    expect((await status(db, second)).reports[0]).toMatchObject({ state: "open", retryUsedAt: null });
    expect(await db.transaction(tx => withinRetryCaps(tx, "author", new Date(now.getTime() + 86401_000), { perMember: 1, total: 1 }))).toBe(true);
  });

  it("discards a result when the draft changes during retranslation, and does not publish the old report", async () => {
    const { db, id } = await ready();
    await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    await runRetry(db, async req => {
      await updateDraft(db, "author", id, { ...source, body: "A new fern." });
      return retry.translate(req);
    });
    const current = await status(db, id);
    expect(current).toMatchObject({ state: "older", reports: [] });
    expect(current.older?.body.flags).not.toContain(FLAG_RETRIED_AFTER_REPORT);
    expect((await publishDraft(db, "author", id, { now })).ok).toBe(true);
    expect(await db.select().from(translationReports)).toHaveLength(0);
    expect(await db.select().from(draftTranslationRetryUses)).toHaveLength(1);
  });

  it("publishes the original when a retry is still running", async () => {
    const { db, id } = await ready();
    await changeDraftTranslationReport(db, "author", id, "fr", first, opts);
    await runRetry(db, async req => {
      expect((await publishDraft(db, "author", id, { now })).ok).toBe(true);
      return retry.translate(req);
    });
    expect(await db.select().from(translations)).toHaveLength(0);
    expect(await db.select().from(translationReports)).toHaveLength(0);
    expect(await db.select().from(draftTranslations)).toHaveLength(0);
  });
});
