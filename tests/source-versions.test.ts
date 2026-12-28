import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { entries, entryRevisions, translationRevisions, translations } from "~/lib/db/schema";
import { recordRevision } from "~/lib/translation-revisions.server";
import { addMember, createTestDb } from "./helpers/db";

it("preserves the translated version when carried, but not when rewritten, and erases only one occurrence", async () => {
  const db = await createTestDb();
  const authorId = "version_author";
  await addMember(db, authorId, authorId);
  const [post] = await db.insert(entries).values({ kind: "topic", authorId, lang: "ja", body: "A" }).returning();
  const entryId = post.id;
  const key = { entryId, field: "body", lang: "de", kind: "primary" };
  const first = { ...key, text: "first", mentionRevision: 0 };
  const [original] = await db.insert(translations).values(first).returning();
  await db.transaction(async tx => {
    await tx.update(translations).set({ mentionRevision: 1 }).where(eq(translations.id, original.id));
    await tx.update(entries).set({ lang: "en", mentionRevision: 1 }).where(eq(entries.id, entryId));
  });
  const [old] = await db.insert(entryRevisions).values({ entryId, body: "A", editorId: authorId, mentionRevision: 1 }).returning();
  await db.update(entries).set({ body: "B", mentionRevision: 2 }).where(eq(entries.id, entryId));
  await db.insert(entryRevisions).values({ entryId, body: "B", editorId: authorId, mentionRevision: 2 });
  await db.update(entries).set({ body: "A", mentionRevision: 3 }).where(eq(entries.id, entryId));
  const states = (await db.execute(sql`select version_id from revision_control.source_states where entry_id = ${entryId} order by revision`) as { rows: Record<string, unknown>[] }).rows;
  expect(states).toHaveLength(4);
  expect(states[0]).toEqual(states[1]);
  expect(new Set(states.map(row => row.version_id)).size).toBe(3);
  await recordRevision(db, key, "report_retry", new Date());
  const [history] = await db.select().from(translationRevisions);
  expect(history).toMatchObject({ versionId: original.versionId, mentionRevision: 1 });
  const [later] = await db.update(translations).set({ text: "last", mentionRevision: 3 }).where(eq(translations.id, original.id)).returning();
  expect(later.versionId).not.toBe(original.versionId);
  await db.update(entryRevisions).set({ deletedAt: new Date(), body: "" }).where(eq(entryRevisions.id, old.id));
  await expect(db.insert(translations).values({ ...first, kind: "secondary" })).rejects.toThrow();
  await expect(db.insert(translations).values({ ...first, lang: "fr", mentionRevision: 1 })).rejects.toThrow();
  expect(await db.select().from(translationRevisions)).toHaveLength(0);
  expect(await db.select().from(translations)).toEqual([later]);
  expect((await db.execute(sql`select revision from revision_control.translation_uses where entry_id = ${entryId} and active`) as { rows: Record<string, unknown>[] }).rows)
    .toEqual([{ revision: 3 }]);
  await expect(db.update(entryRevisions).set({ deletedAt: null, body: "A" }).where(eq(entryRevisions.id, old.id))).rejects.toThrow();
  await expect(db.update(entries).set({ mentionRevision: 0 }).where(eq(entries.id, entryId))).rejects.toThrow();
  await db.update(entries).set({ deletedAt: new Date(), sourceHash: null, body: "" }).where(eq(entries.id, entryId));
  await expect(db.update(entries).set({ deletedAt: null, body: "A", mentionRevision: 4 }).where(eq(entries.id, entryId))).rejects.toThrow();
  await expect(db.insert(translations).values({ ...first, lang: "fr", mentionRevision: 2 })).rejects.toThrow();
});

it("adds a source language without authorizing a translation language or changing the interface", async () => {
  const db = await createTestDb();
  const authorId = "language_author";
  await addMember(db, authorId, authorId);
  await db.execute(sql`insert into catalog.language_tags(tag) values ('nl')`);
  await db.execute(sql`insert into catalog.source_languages(tag, language_tag) values ('nl','nl')`);
  const [post] = await db.insert(entries).values({ kind: "topic", authorId, lang: "nl", body: "A" }).returning();
  await expect(db.insert(translations).values({
    entryId: post.id, field: "body", lang: "nl", kind: "primary", text: "B", mentionRevision: 0,
  })).rejects.toThrow();
  expect((await db.execute(sql`select tag from catalog.interface_languages where tag = 'nl'`) as { rows: Record<string, unknown>[] }).rows).toHaveLength(0);
});
