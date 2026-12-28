import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { createTopic, editEntry } from "~/lib/entries.server";
import { deleteEntryRevision } from "~/lib/entry-history.server";
import { entries, entryRevisions, jobs } from "~/lib/db/schema";
import { retryFailedTranslations } from "~/lib/jobs/translation-recovery.server";
import { enqueue } from "~/lib/jobs/queue.server";
import { addMember, createTestDb } from "./helpers/db";

const now = new Date("2026-10-17T03:00:00Z");
it("recovers only transient failures on visible current posts, once daily and at most three times", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const [post] = await db.insert(entries).values({ kind: "topic", authorId: "writer", lang: "ja", body: "source", sourceHash: "h" }).returning();
  const ids: number[] = [];
  for (const [lang, lastError, sourceHash] of [["en", "APIError: 503 service unavailable", "h"], ["fr", "LlmError: invalid translation structure", "h"], ["de", "Error: network fetch failed", "old"]] as const) {
    const { id } = await enqueue(db, "translate_entry", { entryId: post.id, lang, sourceHash }, { dedupeKey: `${post.id}:${lang}:${sourceHash}` });
    await db.update(jobs).set({ status: "failed", attempts: 10, lastError }).where(eq(jobs.id, id));
    ids.push(id);
  }
  const invalidPayload = await enqueue(db, "translate_title", { entryId: post.id, lang: "en", sourceHash: "h" });
  await db.update(jobs).set({ status: "failed", attempts: 4, lastError: "InvalidJobPayloadError: Invalid translate_title payload" }).where(eq(jobs.id, invalidPayload.id));
  expect(await retryFailedTranslations(db, now)).toBe(1);
  expect((await db.select().from(jobs).where(eq(jobs.id, invalidPayload.id)))[0]).toMatchObject({ status: "failed", attempts: 4 });
  expect((await db.select().from(jobs).where(eq(jobs.id, ids[0])))[0]).toMatchObject({ status: "queued", attempts: 0 });
  await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, ids[0]));
  expect(await retryFailedTranslations(db, now)).toBe(0);
  for (const day of [18, 19]) {
    expect(await retryFailedTranslations(db, new Date(`2026-10-${day}T03:00:00Z`))).toBe(1);
    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, ids[0]));
  }
  expect(await retryFailedTranslations(db, new Date("2026-10-20T03:00:00Z"))).toBe(0);
});

it("does not recover while the budget is stopped or the source/topic is hidden or deleted", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const [post] = await db.insert(entries).values({ kind: "topic", authorId: "writer", lang: "ja", body: "source", sourceHash: "h" }).returning();
  const [reply] = await db.insert(entries).values({ kind: "reply", threadId: post.id, authorId: "writer", lang: "ja", body: "reply", sourceHash: "r" }).returning();
  for (const entry of [post, reply]) {
    await db.insert(jobs).values({ kind: "translate_entry", payload: { entryId: entry.id, lang: "en", sourceHash: entry.sourceHash }, status: "failed", attempts: 10, lastError: "TimeoutError: network timeout" });
  }
  expect(await retryFailedTranslations(db, now, { LLM_MONTHLY_BUDGET_USD: "0" })).toBe(0);
  await db.update(entries).set({ hiddenAt: now }).where(eq(entries.id, post.id));
  expect(await retryFailedTranslations(db, now)).toBe(0);
  await db.update(entries).set({ hiddenAt: null, deletedAt: now }).where(eq(entries.id, post.id));
  expect(await retryFailedTranslations(db, now)).toBe(0);
});

it("retains the recovery allowance through a withdrawal and a return to the same source", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const original = { title: "Original", body: "First version", lang: "ja" };
  const topic = await createTopic(db, "writer", original);
  if (!topic.ok) throw new Error(topic.error);
  const [first] = await db.select().from(entries);
  const fail = async () => {
    await db.delete(jobs).where(and(eq(jobs.kind, "translate_entry"), eq(jobs.status, "queued")));
    const [job] = await db.insert(jobs).values({ kind: "translate_entry", status: "failed", attempts: 10,
      lastError: "TimeoutError: network timeout", payload: { entryId: topic.id, lang: "en", sourceHash: first.sourceHash } }).returning();
    return job.id;
  };
  const id = await fail();
  for (const day of [17, 18, 19]) {
    expect(await retryFailedTranslations(db, new Date(`2026-10-${day}T03:00:00Z`))).toBe(1);
    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, id));
  }
  expect((await editEntry(db, "writer", topic.id, { ...original, body: "Second version" })).ok).toBe(true);
  const [old] = await db.select().from(entryRevisions);
  expect(await deleteEntryRevision(db, "writer", topic.id, old.id)).toEqual({ ok: true });
  expect(await db.select().from(jobs).where(eq(jobs.id, id))).toEqual([]);
  expect((await editEntry(db, "writer", topic.id, original)).ok).toBe(true);
  expect((await db.select().from(entries))[0].sourceHash).toBe(first.sourceHash);
  await fail();
  expect(await retryFailedTranslations(db, new Date("2026-10-20T03:00:00Z"))).toBe(0);
});
