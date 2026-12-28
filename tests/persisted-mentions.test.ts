import { sourceHash } from "~/lib/source-hash.server";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { entries, entryMentionSnapshots, entryRevisions, jobs, memberSignatures, profiles, translationRevisions, translations, user } from "~/lib/db/schema";
import { createTopic, editEntry, getThread, softDeleteEntry } from "~/lib/entries.server";
import { deleteEntryRevision } from "~/lib/entry-history.server";
import { createSourceLanguageHandlers, SOURCE_LANGUAGE_JOB } from "~/lib/jobs/source-language-jobs.server";
import { PG_MODE } from "./helpers/pg-test";
import { loadEntryDisplays } from "~/lib/entry-display.server";
import { changeHandle, createProfile } from "~/lib/profiles.server";
import { countStaleRenderCache, rebuildRenderCache } from "~/lib/render-cache.server";
import { saveRenderedEntry, saveRenderedTranslation } from "~/lib/render-cache.server";
import { backfillMentionSnapshots, resolveSavedMentionsFor, resolveSourceSnapshotsFor, resolveTranslationMentionsFor } from "~/lib/mentions.server";
import { addMember, createTestDb } from "./helpers/db";

const now = new Date("2026-10-03T00:00:00Z");
const later = new Date(now.getTime() + 90 * 86_400_000);
async function setup(body = "@hana さん") {
  const db = await createTestDb();
  await addMember(db, "author", "amina");
  await addMember(db, "original", "hana");
  const topic = await createTopic(db, "author", { lang: "ja", title: "Names", body }, { now });
  if (!topic.ok) throw new Error(topic.error);
  const [person] = await db.select().from(profiles).where(eq(profiles.userId, "original"));
  return { db, id: topic.id, href: `/u/id/${(person as typeof person & { publicId: string }).publicId}` };
}
async function reuse(db: Awaited<ReturnType<typeof createTestDb>>) {
  expect(await changeHandle(db, "original", "hanna", { now })).toMatchObject({ ok: true });
  await db.insert(user).values({ id: "new", name: "", email: "new@example.com", emailVerified: true });
  expect(await createProfile(db, "new", { handle: "hana", homeArea: "ja" }, { now: later })).toMatchObject({ ok: true });
}

it("links each saved original to its member after a rename, reuse, and render rebuild", async () => {
  const { db, id, href } = await setup();
  expect((await getThread(db, id))?.topic.html).toContain(`href="${href}"`);
  await reuse(db);
  await db.update(entries).set({ html: null, htmlVersion: 0 }).where(eq(entries.id, id));
  await rebuildRenderCache(db);
  const html = (await getThread(db, id))?.topic.html;
  expect(html).toContain(`href="${href}"`);
  expect(html).toContain(">@hana</a>");
});

it("renders translations and a restored deleted original from the same saved bindings", async () => {
  const { db, id, href } = await setup();
  await reuse(db);
  await db.transaction(tx => softDeleteEntry(tx, id));
  await db.update(entries).set({ deletedAt: null }).where(eq(entries.id, id));
  const [row] = await db.select().from(entries).where(eq(entries.id, id));
  await db.insert(translations).values({ entryId: id, field: "body", lang: "en", kind: "primary", text: "Dear @hana, hello.", engine: "fake", model: "fake-1", sourceHash: row.sourceHash });
  const display = await loadEntryDisplays(db, [{ id, kind: "topic", lang: "ja", sourceHash: row.sourceHash }], { readLangs: ["en"], displayLang: "en" });
  expect(display.get(id)?.translation?.html).toContain(`href="${href}"`);
  expect((await getThread(db, id))?.topic.html).toContain(`href="${href}"`);
});

it("inherits exact spellings on edit while resolving only newly written spellings", async () => {
  const { db, id, href } = await setup("@hana @absent");
  await reuse(db);
  await addMember(db, "late", "absent");
  const [newPerson] = await db.select().from(profiles).where(eq(profiles.userId, "new"));
  const newHref = `/u/id/${(newPerson as typeof newPerson & { publicId: string }).publicId}`;
  expect(await editEntry(db, "author", id, { title: "Names", body: "@hana @HANA @absent" })).toMatchObject({ ok: true });
  const html = (await getThread(db, id))?.topic.html ?? "";
  expect(html).toContain(`href="${href}">@hana</a>`);
  expect(html).toContain(`href="${newHref}">@HANA</a>`);
  expect(html).not.toMatch(/class="mention"[^>]*>@absent/);
  const saved = await db.select().from(entryMentionSnapshots).where(eq(entryMentionSnapshots.entryId, id));
  expect(saved).toHaveLength(2);
});

it("never promotes an unresolved spelling during rebuild or a title-only edit", async () => {
  const { db, id } = await setup("Hello @absent.");
  await addMember(db, "late", "absent");
  await db.update(entries).set({ html: null, htmlVersion: 0 }).where(eq(entries.id, id));
  await rebuildRenderCache(db);
  expect((await getThread(db, id))?.topic.html).not.toContain('class="mention"');
  await editEntry(db, "author", id, { title: "New title", body: "Hello @absent." });
  expect((await getThread(db, id))?.topic.html).not.toContain('class="mention"');
});

it("rolls back the post and its binding snapshot together", async () => {
  const { db } = await setup();
  await expect(db.transaction(async tx => {
    const created = await createTopic(tx, "author", { lang: "ja", title: "Rollback", body: "@hana" });
    if (!created.ok) throw new Error(created.error);
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect(await db.select().from(entryMentionSnapshots)).toHaveLength(1);
});

it("uses a distinct binding revision when an edit returns to a previous body and hash", async () => {
  const { db, id, href } = await setup();
  const [old] = await db.select().from(entries).where(eq(entries.id, id));
  await reuse(db);
  await editEntry(db, "author", id, { title: "Names", body: "No mention now." });
  await editEntry(db, "author", id, { title: "Names", body: "@hana さん" });
  const [current] = await db.select().from(entries).where(eq(entries.id, id));
  expect(current.sourceHash).toBe(old.sourceHash);
  expect(current.mentionRevision).toBe(old.mentionRevision + 2);
  expect(current.html).not.toContain(href);
  expect(await saveRenderedEntry(db, id, old.body, { html: old.html!, cardHtml: old.cardHtml }, old.sourceHash, old.mentionRevision)).toBe(false);
  const [translation] = await db.insert(translations).values({ entryId: id, field: "body", lang: "en", kind: "primary", text: "Dear @hana", engine: "fake", model: "fake-1", sourceHash: current.sourceHash }).returning();
  expect(await saveRenderedTranslation(db, translation.id, translation.text, { html: old.html!, cardHtml: null }, { entryId: id, source: old.body, sourceHash: old.sourceHash, mentionRevision: old.mentionRevision, translationSourceHash: translation.sourceHash })).toBe(false);
});

it("keeps an older human translation linked to the original recipient after source removal and reintroduction", async () => {
  const { db, id, href } = await setup();
  const [old] = await db.select().from(entries).where(eq(entries.id, id));
  await db.insert(translations).values({ entryId: id, field: "body", lang: "en", kind: "human", text: "Dear @hana", sourceHash: old.sourceHash, mentionRevision: old.mentionRevision });
  await reuse(db);
  await editEntry(db, "author", id, { title: "Names", body: "No mention now." });
  const [changed] = await db.select().from(entries).where(eq(entries.id, id));
  await db.insert(translations).values({ entryId: id, field: "body", lang: "en", kind: "primary", text: "No mention now.", engine: "fake", model: "fake-1", sourceHash: changed.sourceHash, mentionRevision: changed.mentionRevision });
  const view = await loadEntryDisplays(db, [{ id, kind: "topic", lang: "ja", sourceHash: changed.sourceHash }], { readLangs: ["en"], displayLang: "en", forceOlder: new Set([id]) });
  expect(view.get(id)?.translation?.older?.html).toContain(href);
  await editEntry(db, "author", id, { title: "Names", body: "@hana さん" });
  await rebuildRenderCache(db);
  const [human] = await db.select().from(translations).where(eq(translations.kind, "human"));
  expect(human.html).toContain(href);
  expect((await getThread(db, id))?.topic.html).not.toContain(href);

  const [current] = await db.select().from(entries).where(eq(entries.id, id));
  const [legacy, live] = await db.insert(translations).values([
    { entryId: id, field: "body", lang: "fr", kind: "human", text: "Cher @hana", sourceHash: old.sourceHash, html: human.html, htmlVersion: human.htmlVersion },
    { entryId: id, field: "body", lang: "de", kind: "human", text: "Hallo @hana", sourceHash: current.sourceHash, mentionRevision: current.mentionRevision },
  ]).returning();
  // Lose one snapshot before the hash can be disambiguated. A repair can
  // preserve unresolved spellings, never the identity of a prior owner.
  await db.delete(entryMentionSnapshots).where(eq(entryMentionSnapshots.revision, old.mentionRevision));
  expect((await resolveTranslationMentionsFor(db, [legacy])).get(legacy.id)?.size).toBe(0);
  expect(await backfillMentionSnapshots(db)).toBe(1);
  expect((await resolveTranslationMentionsFor(db, [legacy])).get(legacy.id)?.size).toBe(0);
  const show = async () => (await loadEntryDisplays(db, [{ id, kind: "topic", lang: "ja", sourceHash: current.sourceHash }],
    { readLangs: ["fr"], displayLang: "fr" })).get(id)?.translation?.html;
  expect(await show()).toContain("@hana");
  expect(await show()).not.toContain("/u/id/");
  const [first] = await db.select().from(entryRevisions).where(eq(entryRevisions.mentionRevision, old.mentionRevision));
  expect(await deleteEntryRevision(db, "author", id, first.id)).toEqual({ ok: true });
  expect(await db.select().from(translations).where(eq(translations.id, human.id))).toEqual([]);
  expect(await db.select().from(translations).where(eq(translations.id, legacy.id))).toMatchObject([{ html: null }]);
  expect(await saveRenderedTranslation(db, legacy.id, legacy.text, { html: human.html!, cardHtml: human.cardHtml },
    { entryId: id, source: current.body, sourceHash: current.sourceHash, mentionRevision: current.mentionRevision,
      translationMentionRevision: null, translationSourceHash: legacy.sourceHash })).toBe(false);
  await rebuildRenderCache(db);
  expect((await countStaleRenderCache(db)).translations).toBe(0);
  expect(await show()).not.toContain("/u/id/");
  expect(await db.select().from(translations).where(eq(translations.id, legacy.id))).toMatchObject([{ html: null, cardHtml: null }]);
  expect((await resolveTranslationMentionsFor(db, [live])).get(live.id)?.get("hana")?.userId).toBe("new");
  expect((await editEntry(db, "author", id, { title: "Updated", body: current.body })).ok).toBe(true);
  expect(await db.select().from(translations).where(eq(translations.id, live.id))).toMatchObject([{ mentionRevision: current.mentionRevision + 1 }]);
  expect(await db.select().from(translations).where(eq(translations.id, legacy.id))).toMatchObject([
    { mentionRevision: null, sourceHash: old.sourceHash, flags: ["stale"] },
  ]);
});

it("keeps signed bytes and numbered translations when a surviving occurrence lost its snapshot", async () => {
  const { db, id } = await setup();
  const [original] = await db.select().from(entries);
  for (const body of ["B", original.body, "C"]) {
    expect((await editEntry(db, "author", id, { title: original.title, body })).ok).toBe(true);
  }
  const [first, , repeated] = await db.select().from(entryRevisions).orderBy(entryRevisions.id);
  await db.delete(entryMentionSnapshots).where(eq(entryMentionSnapshots.revision, first.mentionRevision));
  const rows = [first, repeated].map((r, i) => ({
    entryId: id, field: "body", kind: "human", lang: i ? "fr" : "en", text: i ? "Second" : "First",
    sourceHash: original.sourceHash, mentionRevision: r.mentionRevision,
  }));
  await db.insert(translations).values([...rows, { ...rows[0], lang: "de", text: "Shared", mentionRevision: null }]);
  await db.insert(translationRevisions).values(rows.map(row => ({ ...row, reason: "human_edit", createdAt: now })));
  await db.insert(memberSignatures).values({ userId: "author", entryId: id, sourceHash: original.sourceHash, operation: "post-topic",
    payload: JSON.stringify({ body: original.body }), payloadHash: "fixture", challenge: "fixture", credentialId: "fixture", publicKey: "fixture",
    rpId: "localhost", origin: "http://localhost", assertion: {}, authenticatorData: "fixture", clientDataJson: "{}", signature: "fixture" });
  expect(await deleteEntryRevision(db, "author", id, repeated.id)).toEqual({ ok: true });
  expect((await db.select().from(translations)).map(row => row.text).sort()).toEqual(["First", "Shared"]);
  expect(await db.select().from(translationRevisions)).toMatchObject([{ text: "First" }]);
  expect(await db.select().from(memberSignatures)).toHaveLength(1);
  expect(await deleteEntryRevision(db, "author", id, first.id)).toEqual({ ok: true });
  expect(await db.select().from(translations)).toEqual([]);
  expect(await db.select().from(translationRevisions)).toEqual([]);
  expect(await db.select().from(memberSignatures)).toEqual([]);
});

it("keeps the live signature and translation when identical text returns in another language", async () => {
  const { db, id } = await setup("Same text");
  const [original] = await db.select().from(entries);
  for (const [body, lang] of [["Other", "ja"], [original.body, "en"]] as const) {
    expect((await editEntry(db, "author", id, { title: original.title, body, lang })).ok).toBe(true);
  }
  const [current] = await db.select().from(entries);
  expect(current.sourceHash).not.toBe(original.sourceHash);
  await db.insert(memberSignatures).values({ userId: "author", entryId: id, sourceHash: current.sourceHash, operation: "post-topic",
    payload: JSON.stringify({ body: original.body }), payloadHash: "fixture", challenge: "fixture", credentialId: "fixture", publicKey: "fixture",
    rpId: "localhost", origin: "http://localhost", assertion: {}, authenticatorData: "fixture", clientDataJson: "{}", signature: "fixture" });
  await db.insert(translations).values({ entryId: id, sourceHash: current.sourceHash, mentionRevision: current.mentionRevision,
    field: "body", lang: "fr", kind: "human", text: "Current" });
  const [first] = await db.select().from(entryRevisions).orderBy(entryRevisions.id);
  expect(await deleteEntryRevision(db, "author", id, first.id)).toEqual({ ok: true });
  expect(await db.select().from(memberSignatures)).toMatchObject([{ sourceHash: current.sourceHash }]);
  expect(await db.select().from(translations)).toMatchObject([{ text: "Current" }]);
});

it("removes a retained pre-correction copy on the last withdrawal even with complete snapshots", async () => {
  const { db, id } = await setup();
  const [original] = await db.select().from(entries);
  const hash = sourceHash(original.title, original.body, "en");
  expect(hash).not.toBe(original.sourceHash);
  await db.insert(memberSignatures).values({ userId: "author", entryId: id, sourceHash: hash, operation: "post-topic",
    payload: JSON.stringify({ body: original.body }), payloadHash: "fixture", challenge: "fixture", credentialId: "fixture", publicKey: "fixture",
    rpId: "localhost", origin: "http://localhost", assertion: {}, authenticatorData: "fixture", clientDataJson: "{}", signature: "fixture" });
  await db.insert(translationRevisions).values({ entryId: id, sourceHash: hash, field: "body", lang: "fr", kind: "human", text: "Old", reason: "human_edit", createdAt: now });
  await db.insert(jobs).values({ kind: "translate_entry", status: "failed", payload: { entryId: id, sourceHash: hash, paidTranslationCalls: { text: "Old copy" } } });
  expect((await editEntry(db, "author", id, { title: original.title, body: "C" })).ok).toBe(true);
  const [revision] = await db.select().from(entryRevisions);
  expect(await deleteEntryRevision(db, "author", id, revision.id)).toEqual({ ok: true });
  expect(await db.select().from(memberSignatures)).toEqual([]);
  expect(await db.select().from(translationRevisions)).toEqual([]);
  expect(JSON.stringify(await db.select().from(jobs))).not.toContain("Old copy");
});

it("recovers missing bindings without linking a reused handle even on subsequent edits", async () => {
  const { db, id } = await setup();
  await db.delete(entryMentionSnapshots).where(eq(entryMentionSnapshots.entryId, id));
  await reuse(db);
  expect(await backfillMentionSnapshots(db)).toBe(1);
  expect(await db.select().from(entryMentionSnapshots)).toMatchObject([
    { body: "", bindings: [{ spelling: "@hana", userId: null }] },
  ]);
  expect(await editEntry(db, "author", id, { title: "Title only", body: "@hana さん" })).toMatchObject({ ok: true });
  expect((await getThread(db, id))?.topic.html).not.toContain('class="mention"');
});

it("reads only requested snapshot pairs and batches repeated recipients across a page", async () => {
  const queries: string[] = [];
  const db = await createTestDb({ logger: { logQuery: query => { queries.push(query); } } });
  await addMember(db, "author", "amina");
  await addMember(db, "original", "hana");
  const posts = await db.insert(entries).values(Array.from({ length: 20 }, () =>
    ({ kind: "topic", authorId: "author", body: "@hana", lang: "en", mentionRevision: 1 }))).returning();
  await db.insert(entryMentionSnapshots).values(posts.flatMap(post => [0, 1].map(revision => ({
    entryId: post.id, revision, body: "", sourceHash: "same", bindings: [{ spelling: "@hana", prefix: "hana", userId: revision ? "original" : "author" }],
  }))));
  queries.length = 0;
  expect(await backfillMentionSnapshots(db)).toBe(0);
  expect(queries).toHaveLength(1);
  queries.length = 0;
  const saved = await resolveSavedMentionsFor(db, posts);
  for (const post of posts) expect(saved.get(post.id)?.get("hana")?.userId).toBe("original");
  expect(queries).toHaveLength(2);
  queries.length = 0;
  const sources = await resolveSourceSnapshotsFor(db, posts.map(post => post.id));
  expect(sources.get(posts[0].id)?.mentions.get("hana")?.userId).toBe("original");
  expect(queries).toHaveLength(2);
  queries.length = 0;
  const targets = await resolveTranslationMentionsFor(db, [
    ...posts.map(post => ({ id: post.id, entryId: post.id, sourceHash: "same", mentionRevision: 0 })),
    { id: -1, entryId: posts[0].id, sourceHash: "same", mentionRevision: null },
  ]);
  expect(targets.get(-1)?.size).toBe(0);
  for (const post of posts) expect(targets.get(post.id)?.get("hana")?.userId).toBe("author");
  expect(queries).toHaveLength(3);
});

it("erases each state of the old text after a language-only correction and an edit", async () => {
  const db = await createTestDb();
  await addMember(db, "author", "amina");
  await addMember(db, "original", "hana");
  const old = "こんにちは @hana さん。今日はよいお天気です。";
  const post = await createTopic(db, "author", { lang: "en", langSource: "default", title: "Test", body: old });
  if (!post.ok) throw new Error(post.error);
  const [before] = await db.select().from(entries);
  const [job] = await db.select().from(jobs).where(eq(jobs.kind, SOURCE_LANGUAGE_JOB));
  const check = createSourceLanguageHandlers({ completer: { engine: "fake", model: "fake-source-language", async complete() {
    return { text: JSON.stringify({ code: "ja", confident: true }), inputTokens: 5, outputTokens: 3 };
  } } });
  await check[SOURCE_LANGUAGE_JOB](job, { db, now });
  const [corrected] = await db.select().from(entries);
  expect(corrected.mentionRevision).toBe(1);
  expect(await db.select().from(entryMentionSnapshots).orderBy(entryMentionSnapshots.revision)).toMatchObject(
    [0, 1].map(revision => ({ body: "", revision, bindings: [{ userId: "original" }] })),
  );
  expect((await editEntry(db, "author", post.id, { title: "Edited", body: "別の内容です。" })).ok).toBe(true);
  const [revision] = await db.select().from(entryRevisions);
  expect(revision.mentionRevision).toBe(1);
  await db.insert(memberSignatures).values({ userId: "author", entryId: post.id, sourceHash: before.sourceHash, operation: "post-topic",
    payload: JSON.stringify({ body: old }), payloadHash: "fixture", challenge: "fixture", credentialId: "fixture", publicKey: "fixture",
    rpId: "localhost", origin: "http://localhost", assertion: {}, authenticatorData: "fixture", clientDataJson: "{}", signature: "fixture" });
  await db.insert(translationRevisions).values([before.sourceHash, corrected.sourceHash].map(hash => ({
    entryId: post.id, sourceHash: hash, lang: "fr", text: "Old translation", kind: "human", field: "body", reason: "human_edit", createdAt: now,
  })));
  await db.insert(jobs).values({ kind: "translate_entry", status: "running", payload: { entryId: post.id, sourceHash: before.sourceHash,
    paidTranslationCalls: { ["a".repeat(64)]: { result: { text: "Paid copy" } } } } });
  expect(await deleteEntryRevision(db, "author", post.id, revision.id)).toEqual({ ok: true });
  expect(await backfillMentionSnapshots(db)).toBe(0);
  expect(await db.select().from(entryMentionSnapshots)).toEqual([expect.objectContaining({ revision: 2, body: "", bindings: [] })]);
  expect(await db.select().from(memberSignatures)).toEqual([]);
  expect(await db.select().from(translationRevisions)).toEqual([]);
  const remaining = JSON.stringify(await db.select().from(jobs));
  expect(remaining).not.toContain("Paid copy");
  expect(remaining).not.toContain(before.sourceHash!);
  expect(remaining).not.toContain(corrected.sourceHash!);
  await expect(db.insert(entryMentionSnapshots).values({ entryId: post.id, revision: 0, body: old, bindings: [] })).rejects.toThrow();
});

it.skipIf(!PG_MODE)("rechecks a missing historical binding after a concurrent withdrawal", { tags: ["postgres"] }, async () => {
  const { db, id } = await setup();
  expect((await editEntry(db, "author", id, { title: "New", body: "Different" })).ok).toBe(true);
  const [old] = await db.select().from(entryRevisions);
  await db.delete(entryMentionSnapshots).where(eq(entryMentionSnapshots.revision, 0));
  let repair: Promise<number> | undefined;
  let inserted;
  try {
    await db.transaction(async gate => {
      expect(await deleteEntryRevision(gate, "author", id, old.id)).toEqual({ ok: true });
      repair = backfillMentionSnapshots(db);
      void repair.catch(() => {});
      await expect.poll(async () => {
        const { rows } = await gate.execute(sql`select count(*)::int as waiting from pg_locks
          where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`) as { rows: { waiting: number }[] };
        return rows[0].waiting;
      }).toBeGreaterThan(0);
    });
  } finally {
    inserted = await repair;
  }
  expect(inserted).toBe(0);
  expect(await db.select().from(entryMentionSnapshots)).toMatchObject([{ revision: 1 }]);
});
