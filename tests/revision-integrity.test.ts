import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { entries, entryMentionSnapshots, entryRevisions, stances } from "~/lib/db/schema";
import { addMember, createTestDb } from "./helpers/db";

it("checks thread roots and immediate parents separately, even for direct SQL writes", async () => {
  const db = await createTestDb();
  const authorId = "thread_owner";
  await addMember(db, authorId, authorId);
  const post = { authorId, lang: "ja", body: "example" };
  const [a, b] = await db.insert(entries).values([
    { ...post, kind: "topic" }, { ...post, kind: "topic", title: "Question", asksStance: true },
  ]).returning();
  const reply = { ...post, kind: "reply", threadId: a.id };
  const [parent] = await db.insert(entries).values(reply).returning();
  const [child] = await db.insert(entries).values({ ...reply, parentId: parent.id }).returning();
  await expect(db.insert(entries).values({ ...post, kind: "reply" })).rejects.toThrow();
  await expect(db.insert(entries).values({ ...reply, kind: "topic" })).rejects.toThrow();
  await expect(db.insert(entries).values({ ...reply, threadId: parent.id })).rejects.toThrow();
  await expect(db.insert(entries).values({ ...reply, threadId: b.id, parentId: parent.id })).rejects.toThrow();
  await expect(db.update(entries).set({ parentId: child.id }).where(eq(entries.id, parent.id))).rejects.toThrow();
  await expect(db.insert(entries).values({ ...post, kind: "topic", asksStance: true, title: "Alternative", altOf: a.id })).rejects.toThrow();
  const stance = { userId: authorId, position: "agree", version: 1, area: "ja" };
  await expect(db.insert(stances).values({ ...stance, questionId: a.id })).rejects.toThrow();
  await db.insert(stances).values({ ...stance, questionId: b.id });
  await expect(db.update(entries).set({ asksStance: false }).where(eq(entries.id, b.id))).rejects.toThrow();
});

it("protects a withdrawn interval against legacy writers without storing a second body", async () => {
  const db = await createTestDb();
  const authorId = "version_owner";
  await addMember(db, authorId, authorId);
  const [entry] = await db.insert(entries).values({ kind: "topic", authorId, lang: "ja", body: "A", mentionRevision: 3 }).returning();
  const entryId = entry.id;
  const snap = (revision: number) => ({ entryId, revision, body: "unnecessary", bindings: [] });
  await db.insert(entryMentionSnapshots).values([0, 1, 2, 3].map(snap));
  const history = { entryId, body: "A", editorId: authorId };
  const [, old] = await db.insert(entryRevisions).values([
    { ...history, mentionRevision: 0 }, { ...history, body: "B", mentionRevision: 2 },
  ]).returning();
  await db.update(entryRevisions).set({ body: "", deletedAt: new Date() }).where(eq(entryRevisions.id, old.id));
  expect(await db.select({ body: entryMentionSnapshots.body, n: entryMentionSnapshots.revision })
    .from(entryMentionSnapshots).orderBy(entryMentionSnapshots.revision)).toEqual([{ body: "", n: 0 }, { body: "", n: 3 }]);
  await expect(db.insert(entryMentionSnapshots).values(snap(1))).rejects.toThrow();
  await expect(db.insert(entryMentionSnapshots).values(snap(2))).rejects.toThrow();
  await db.execute(sql`update entry_mention_snapshots set body = 'legacy write' where entry_id = ${entryId}`);
  expect((await db.select().from(entryMentionSnapshots)).every(row => row.body === "")).toBe(true);
});
