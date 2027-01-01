import { articleReadingDisplay, countReading, recordReading, topArticleReadings } from "~/lib/reading-counts.server";
import { deleteEntry, fixEntry } from "~/lib/moderation.server";
import { deleteAccount } from "~/lib/account-delete.server";
import { deleteOwnEntry, editEntry } from "~/lib/entries.server";
import { deleteEntryRevision } from "~/lib/entry-history.server";
import { pruneReviewCopies } from "~/lib/revision-protection.server";
import type { ModScope } from "~/lib/roles.server";
import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { appeals, entries, entryMentionSnapshots, entryReadingCounts, entryRevisions, memberSignatures, moderationActions, reports, retentionHold, translationReports } from "~/lib/db/schema";
import { createAppeal, decideAppeal, getAppealableAction, listOpenAppeals } from "~/lib/appeals.server";
import { pruneDeletedEntries } from "~/lib/entry-retention.server";
import { runMaintenanceCleanup } from "~/lib/jobs/maintenance-jobs.server";
import { PURGED_QUESTION_TITLE } from "~/lib/retention";
import { addMember, createTestDb } from "./helpers/db";
import { PG_MODE } from "./helpers/pg-test";
import type { Db } from "~/lib/db/client.server";
import { FixBeforeNow } from "~/components/fix-before-now";
import { m } from "~/paraglide/messages.js";
import { auditRetentionTransactions, expectBoundedTransactions } from "./helpers/retention";
import type { RetentionResults } from "~/lib/retention-batch.server";

const NOW = new Date("2030-03-31T12:00:00Z"), DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
async function world() {
  const db = await createTestDb();
  for (const [id, handle] of [["a", "alice"], ["m", "moriko"], ["r", "reviewer"]]) await addMember(db, id, handle);
  return db;
}
async function post(db: Db, extra: Partial<typeof entries.$inferInsert> = {}) {
  const [row] = await db.insert(entries).values({ kind: "topic", authorId: "a", lang: "en", title: "Private title", body: "Private source", sourceHash: "private-hash", deletedAt: ago(31), ...extra }).returning();
  return row;
}
async function revision(db: Db, entryId: number, fixed: boolean) {
  const [rev] = await db.insert(entryRevisions).values({ entryId, title: "Earlier title", body: "Earlier body", editorId: "a" }).returning();
  if (!fixed) return { rev, action: null };
  const [action] = await db.insert(moderationActions).values({ action: "fix_entry", targetEntryId: entryId, actorId: "m", reason: "other", revisionId: rev.id }).returning();
  return { rev, action };
}

it.skipIf(!PG_MODE).each([1, 100])("drains 350 available revisions past %i locked copies in one invocation", { tags: ["postgres"], timeout: 30_000 }, async lockedCount => {
  const db = await world();
  const sources = await db.insert(entries).values(Array.from({ length: lockedCount + 350 }, () => ({ kind: "topic" as const, authorId: "a", lang: "en" as const, body: "", deletedAt: ago(31) }))).returning();
  const revisions = await db.insert(entryRevisions).values(sources.map(entry => ({ entryId: entry.id, body: "Private revision", editorId: "a" }))).returning();
  await auditRetentionTransactions(db, [entries, entryRevisions]);
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
  const held = db.transaction(async tx => {
    for (const revision of revisions.slice(0, lockedCount)) await tx.select().from(entryRevisions).where(eq(entryRevisions.id, revision.id)).for("update");
    entered(); await gate;
  });
  await inside;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const results: RetentionResults = {};
    expect(await pruneDeletedEntries(db, NOW, results)).toMatchObject({ revisionsDeleted: 350 });
    expect(results.entry_content).toMatchObject({ removed: 350, remaining: lockedCount, skipped: lockedCount, stop: "deferred" });
    expect((await db.select().from(entryRevisions)).map(row => row.id).sort((a, b) => a - b)).toEqual(revisions.slice(0, lockedCount).map(row => row.id).sort((a, b) => a - b));
    await expectBoundedTransactions(db, 350);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`"skipped":${lockedCount}`));
  } finally { log.mockRestore(); release(); await held; }
  expect(await pruneDeletedEntries(db, NOW)).toMatchObject({ revisionsDeleted: lockedCount });
  expect(await db.select().from(entryRevisions)).toEqual([]);
});

it("keeps content up to the cutoff, removes all source copies after it, and preserves reply positions", async () => {
  const db = await world();
  const topic = await post(db, { deletedAt: ago(30) });
  const reply = await post(db, { kind: "reply", title: null, threadId: topic.id, parentId: null, deletedAt: ago(30) });
  const child = await post(db, { kind: "reply", title: null, threadId: topic.id, parentId: reply.id, deletedAt: null });
  await revision(db, reply.id, false);
  await db.insert(entryMentionSnapshots).values({ entryId: reply.id, revision: 0, sourceHash: "h", body: "Copied body", bindings: [] });
  await db.insert(memberSignatures).values({ userId: "a", entryId: reply.id, operation: "create-reply", payload: '{"input":{"body":"Copied body"}}', payloadHash: "h", challenge: "c", credentialId: "k", publicKey: "k", rpId: "example.org", origin: "https://example.org", assertion: {}, authenticatorData: "a", clientDataJson: "c", signature: "s" });
  expect(await pruneDeletedEntries(db, NOW)).toEqual({ entries: 0, revisionsDeleted: 0, revisionsPruned: 0 });
  const after = new Date(NOW.getTime() + 1);
  expect(await pruneDeletedEntries(db, after)).toMatchObject({ entries: 2, revisionsDeleted: 1, revisionsPruned: 0 });
  expect((await db.select().from(entries).where(eq(entries.id, reply.id)))[0]).toMatchObject({ body: "", title: null, sourceHash: null, threadId: topic.id, parentId: null, deletedAt: ago(30) });
  expect((await db.select().from(entries).where(eq(entries.id, child.id)))[0]).toMatchObject({ body: "Private source", parentId: reply.id });
  expect(await db.select().from(entryRevisions)).toEqual([]);
  expect(await db.select().from(entryMentionSnapshots)).toEqual([]);
  expect(await db.select().from(memberSignatures)).toEqual([]);
  expect(await pruneDeletedEntries(db, after)).toEqual({ entries: 0, revisionsDeleted: 0, revisionsPruned: 0 });
});

it.each(["post", "account", "open appeal"])("purges withdrawn correction evidence with the deleted source (%s)", async scenario => {
  const db = await world();
  const topic = await post(db, { deletedAt: null, asksStance: true, stanceLockedAt: ago(34) });
  const fixed = await fixEntry(db, { id: "m", scope: { operator: true, langs: [] } }, {
    entryId: topic.id, sourceHash: topic.sourceHash, title: topic.title, body: "Corrected text", note: "Typo",
  }, { now: ago(33) });
  if (!fixed.ok) throw new Error(fixed.error);
  expect(await deleteEntryRevision(db, "a", topic.id, fixed.revisionId, ago(32))).toEqual({ ok: true });
  if (scenario === "account") {
    await deleteAccount(db, "a", { confirmation: "alice", posts: "delete" }, { now: ago(30) });
  } else {
    expect(await deleteOwnEntry(db, "a", topic.id, { now: ago(30) })).toMatchObject({ ok: true });
  }
  const stored = async () => (await db.select().from(entryRevisions).where(eq(entryRevisions.id, fixed.revisionId)))[0];
  await pruneReviewCopies(db);
  await pruneDeletedEntries(db, NOW);
  expect((await stored()).reviewCopy).toMatchObject({ title: topic.title, body: topic.body });
  const after = new Date(NOW.getTime() + 1);
  if (scenario === "open appeal") {
    const appeal = await createAppeal(db, "a", fixed.actionId, "Please review", { now: NOW });
    if (!appeal.ok) throw new Error(appeal.error);
    await pruneReviewCopies(db);
    expect((await pruneDeletedEntries(db, after)).entries).toBe(0);
    expect((await stored()).reviewCopy?.body).toBe(topic.body);
    expect(await decideAppeal(db, { id: "r", scope: { operator: true, langs: [] } }, appeal.id,
      { decision: "upheld", note: "Reviewed" }, { now: after })).toMatchObject({ ok: true });
  }
  expect(await pruneDeletedEntries(db, after)).toMatchObject({ entries: 1, revisionsPruned: 1 });
  expect(await stored()).toMatchObject({ title: null, body: "", reviewCopy: null });
});

it("finds a withdrawn copy even when a previous cleanup already emptied the source and revision", async () => {
  const db = await world();
  const topic = await post(db, { title: null, body: "", sourceHash: null });
  const { rev } = await revision(db, topic.id, true);
  await db.update(entryRevisions).set({ title: null, body: "", deletedAt: ago(32),
    reviewCopy: { title: rev.title, body: rev.body, bindings: [] } }).where(eq(entryRevisions.id, rev.id));
  expect(await pruneDeletedEntries(db, NOW)).toEqual({ entries: 0, revisionsDeleted: 0, revisionsPruned: 1 });
  expect((await db.select().from(entryRevisions))[0].reviewCopy).toBeNull();
});

it("purges a deleted reply's withdrawn version even while its topic stays hidden", async () => {
  const db = await world();
  const topic = await post(db, { deletedAt: null });
  const reply = await post(db, { kind: "reply", threadId: topic.id, parentId: null, title: null, deletedAt: null });
  expect(await editEntry(db, "a", reply.id, { body: "Edited reply" }, { kind: "reply", now: ago(34) })).toMatchObject({ ok: true });
  const [rev] = await db.select().from(entryRevisions);
  const [hide] = await db.insert(moderationActions).values({ targetEntryId: reply.id, action: "hide", actorId: "m", reason: "spam" }).returning();
  const appeal = await createAppeal(db, "a", hide.id, "Review this hide", { now: ago(33) });
  if (!appeal.ok) throw new Error(appeal.error);
  expect(await deleteEntryRevision(db, "a", reply.id, rev.id, ago(32))).toEqual({ ok: true });
  await db.update(entries).set({ hiddenAt: ago(31) }).where(eq(entries.id, topic.id));
  expect(await decideAppeal(db, { id: "r", scope: { operator: true, langs: [] } }, appeal.id,
    { decision: "upheld", note: "Reviewed" }, { now: ago(31) })).toMatchObject({ ok: true });
  expect(await deleteOwnEntry(db, "a", reply.id, { now: ago(30) })).toMatchObject({ ok: true });
  await pruneReviewCopies(db);
  await pruneDeletedEntries(db, NOW);
  expect((await db.select().from(entryRevisions))[0].reviewCopy?.body).toBe(reply.body);
  expect(await pruneDeletedEntries(db, new Date(NOW.getTime() + 1))).toMatchObject({ entries: 1, revisionsDeleted: 1 });
  expect(await db.select().from(entryRevisions)).toEqual([]);
});

it("keeps hidden, operator-deleted and appealed content, including an appeal on a report's member action", async () => {
  const db = await world();
  const hidden = await post(db, { hiddenAt: ago(32) });
  const operator = await post(db);
  const [deleted] = await db.insert(moderationActions).values({ action: "delete", targetEntryId: operator.id, actorId: "m", reason: "other" }).returning();
  await db.update(entries).set({ moderationActionId: deleted.id }).where(eq(entries.id, operator.id));
  const pending = await post(db);
  const { action } = await revision(db, pending.id, true);
  await db.insert(appeals).values({ actionId: action!.id, appellantId: "a", text: "Please review" });
  const allowed = await post(db, { asksStance: true });
  const reported = await post(db);
  const [report] = await db.insert(reports).values({ entryId: reported.id, reporterId: "m", reason: "other", status: "resolved", handledAt: ago(32) }).returning();
  const [suspension] = await db.insert(moderationActions).values({ action: "suspend", targetUserId: "a", reportId: report.id, actorId: "m", reason: "other", until: ago(-1) }).returning();
  await db.insert(appeals).values({ actionId: suspension.id, appellantId: "a", text: "Review the reported post" });
  await pruneDeletedEntries(db, NOW);
  for (const id of [hidden.id, operator.id, pending.id, reported.id]) expect((await db.select().from(entries).where(eq(entries.id, id)))[0].body).toBe("Private source");
  // The original title is erased; a fixed marker satisfies question constraints.
  expect((await db.select().from(entries).where(eq(entries.id, allowed.id)))[0]).toMatchObject({ body: "", title: PURGED_QUESTION_TITLE, asksStance: true });
});

it("explains unavailable original text to both users of the shared appeal comparison", () => {
  const rendered = renderToStaticMarkup(createElement(FixBeforeNow, { before: null, now: { title: "", body: "" }, lang: "en" }));
  expect(rendered).toContain(m.appeal_fix_pruned());
  expect(rendered).toContain('role="status"');
  expect(rendered).not.toContain('data-testid="fix-before"');
});

it("retains only empty referenced revision markers, shows late appeals as unavailable, and never restores them", async () => {
  const db = await world();
  const topic = await post(db, { asksStance: true });
  const { rev, action } = await revision(db, topic.id, true);
  await revision(db, topic.id, false);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMaintenanceCleanup(db, NOW);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"revisionsDeleted":1,"revisionsPruned":1'));
  } finally { log.mockRestore(); }
  expect(await db.select().from(entryRevisions)).toMatchObject([{ id: rev.id, title: null, body: "" }]);
  const late = await createAppeal(db, "a", action!.id, "Please review", { now: NOW });
  if (!late.ok) throw new Error(late.error);
  expect((await getAppealableAction(db, "a", action!.id))?.before).toBeNull();
  expect((await listOpenAppeals(db, { id: "r", scope: { operator: true, langs: [] } })).cards[0].before).toBeNull();
  expect(await decideAppeal(db, { id: "r", scope: { operator: true, langs: [] } }, late.id, { decision: "overturned", note: "Cannot recover purged text" }, { now: NOW })).toMatchObject({ ok: true, reversed: false });
  expect((await db.select().from(entries).where(eq(entries.id, topic.id)))[0]).toMatchObject({ body: "", title: PURGED_QUESTION_TITLE, sourceHash: null });
});

it("preservation stops entry, revision and mention removal", async () => {
  const db = await world();
  const topic = await post(db);
  await revision(db, topic.id, true);
  await db.insert(entryMentionSnapshots).values({ entryId: topic.id, revision: 0, body: "copy", bindings: [] });
  await db.update(retentionHold).set({ active: true });
  await pruneDeletedEntries(db, NOW);
  expect((await db.select().from(entries))[0].body).toBe("Private source");
  expect((await db.select().from(entryRevisions))[0].body).toBe("Earlier body");
  expect(await db.select().from(entryMentionSnapshots)).toHaveLength(1);
});

it("drains sources and large revision and excerpt histories with at most 100 changed rows per transaction", async () => {
  const db = await world();
  const rows = await db.insert(entries).values(Array.from({ length: 350 }, () => ({ kind: "topic", authorId: "a", lang: "en", body: "private", deletedAt: ago(31) }))).returning({ id: entries.id });
  await db.insert(entryRevisions).values(Array.from({ length: 350 }, () => ({ entryId: rows[0].id, body: "private version", editorId: "a" })));
  await db.insert(translationReports).values(Array.from({ length: 350 }, (_, i) => ({ entryId: rows[0].id, lang: "ja", field: "body", reporterId: "r", excerpt: "Translated private text", note: `Reporter's note ${i}`, status: i % 2 ? "open" : "resolved" })));
  await auditRetentionTransactions(db, [entries, entryRevisions, translationReports]);
  expect((await pruneDeletedEntries(db, NOW)).entries).toBe(350);
  expect(await db.select().from(entryRevisions)).toEqual([]);
  expect(await db.select().from(entries).where(eq(entries.body, "private"))).toEqual([]);
  const reports = await db.select().from(translationReports).orderBy(translationReports.id);
  expect(reports).toHaveLength(350);
  reports.forEach((report, i) => expect(report).toMatchObject({ excerpt: "", note: `Reporter's note ${i}`, status: i % 2 ? "open" : "resolved" }));
  await expectBoundedTransactions(db, 1050);
  // Excerpts created after source erasure are still found on subsequent runs.
  const [lateReport] = await db.insert(translationReports).values({ entryId: rows[0].id, lang: "en", field: "title", reporterId: "r", excerpt: "Late copy", note: "Keep this note" }).returning({ id: translationReports.id });
  await pruneDeletedEntries(db, NOW);
  expect((await db.select().from(translationReports).where(eq(translationReports.id, lateReport.id)))[0]).toMatchObject({ excerpt: "", note: "Keep this note" });
});

it.skipIf(!PG_MODE)("an appeal opened during cleanup's entry lock is serialized with pruning", { tags: ["postgres"] }, async () => {
  const db = await world();
  const topic = await post(db);
  const { action } = await revision(db, topic.id, true);
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
  const first = db.transaction(async tx => {
    const result = await createAppeal(tx, "a", action!.id, "Pending review");
    entered(); await gate; return result;
  });
  await inside;
  try {
    // SKIP LOCKED leaves this entry for another pass rather than waiting.
    expect((await pruneDeletedEntries(db, NOW)).entries).toBe(0);
  } finally { release(); }
  expect(await first).toMatchObject({ ok: true });
  expect((await db.select().from(entries).where(eq(entries.id, topic.id)))[0].body).toBe("Private source");
});

it("keeps operator-deleted counts for restoration and purges only counts after the cutoff without an open appeal", async () => {
  const db = await world();
  const topic = await post(db, { deletedAt: null });
  const opts = { method: "browser" as const, readerId: "r", display: { sourceLang: "en", readLang: "en", isTranslated: false } as const, now: ago(32) };
  const confirm = await recordReading(db, topic.id, opts);
  if (!confirm) throw new Error("Missing open");
  expect(await recordReading(db, topic.id, { confirm, readerId: opts.readerId })).toBeTruthy();
  for (let i = 1; i < 5; i++) expect(await countReading(db, topic.id, opts)).toEqual({ counted: true });
  const scope: ModScope = { operator: true, langs: [] };
  const actor = { id: "m", scope };
  const deleteTopic = (now = ago(31)) => deleteEntry(db, actor, { entryId: topic.id, reason: "other", note: "Review fixture." }, { now });
  expect(await deleteTopic()).toMatchObject({ ok: true });
  const [action] = await db.select().from(moderationActions).where(eq(moderationActions.targetEntryId, topic.id));
  expect(await articleReadingDisplay(db, topic.id)).toBeNull();
  expect((await topArticleReadings(db, ago(31))).articles).toEqual([]);
  expect(await createAppeal(db, "a", action.id, "Please review.", { now: ago(30) })).toMatchObject({ ok: true });
  await pruneDeletedEntries(db, NOW);
  expect(await db.select().from(entryReadingCounts)).toMatchObject([{ count: 5, readCount: 1 }]);
  const [appeal] = await db.select().from(appeals);
  expect(await decideAppeal(db, { ...actor, id: "r" }, appeal.id, { decision: "overturned", note: "Restore fixture." }, { now: ago(1) })).toMatchObject({ ok: true, reversed: true });
  expect(await articleReadingDisplay(db, topic.id)).toMatchObject({ total: 5 });
  expect((await topArticleReadings(db, ago(31))).articles).toMatchObject([{ id: topic.id, browser: 5, readCount: 1 }]);
  expect(await deleteTopic(NOW)).toMatchObject({ ok: true });
  await pruneDeletedEntries(db, new Date(NOW.getTime() + 30 * DAY));
  expect(await db.select().from(entryReadingCounts)).toMatchObject([{ count: 5, readCount: 1 }]);
  await pruneDeletedEntries(db, new Date(NOW.getTime() + 31 * DAY));
  expect(await db.select().from(entryReadingCounts)).toEqual([]);
  expect((await db.select().from(entries).where(eq(entries.id, topic.id)))[0].body).toBe("Private source");
});
