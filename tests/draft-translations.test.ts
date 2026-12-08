import { and, eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "~/lib/db/client.server";
import { drafts, draftTranslations, entries, jobs, llmUsage, rateLimits, translations, user } from "~/lib/db/schema";
import { createDraft, deleteDraft, publishDraft, updateDraft } from "~/lib/drafts.server";
import { draftTranslationStatus, requestDraftTranslation } from "~/lib/draft-translations.server";
import { createTranslationHandlers } from "~/lib/jobs/translation-jobs.server";
import { runDueJobs } from "~/lib/jobs/queue.server";
import { createFakeEngine } from "~/lib/llm/engines/fake.server";
import { FLAG_PROVISIONAL_TITLE } from "~/lib/llm/flags";
import type { LlmEnv, TranslationEngine, TranslationRequest } from "~/lib/llm/types";
import { addMember, createTestDb } from "./helpers/db";
import { quietLogger as logger } from "./helpers/logger";

const env = { DRAFT_TRANSLATION_PREVIEW: "1", TRANSLATION_PRIMARY: "fake", ENABLED_LANGS: "ja,en,fr,ko" };
const now = new Date("2031-01-01T00:05:00Z");
const source = { kind: "topic", title: "A title", body: "A private draft about a fern.", lang: "en" } as const;
const work = (db: Db) => db.select().from(jobs).where(eq(jobs.kind, "translate_draft"));

async function setup(input: Parameters<typeof draft>[1] = source) {
  const db = await createTestDb();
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
    for (let hour = 0; hour < 4; hour++) {
      const at = new Date(now.getTime() + hour * 3600_000);
      for (let n = 0; n < 6; n++) {
        await updateDraft(db, "author", id, { ...source, body: `A distinct draft ${hour}-${n}` });
        const result = await request(db, id, "fr", env, at);
        if (n < 5 && hour < 3) expect(result.status).toBe("queued");
        else expect(result).toMatchObject({ status: "limited", resetAt: hour >= 2 ? "2031-01-02T00:00:00.000Z" : `2031-01-01T0${hour + 1}:00:00.000Z` });
      }
    }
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
