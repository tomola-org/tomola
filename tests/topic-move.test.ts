import { afterEach, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { entries, follows, profiles, topicListingStats, topicMoves, translations, villageMembers, villages } from "~/lib/db/schema";
import { createReply, createTopic, editEntry } from "~/lib/entries.server";
import { readEntryHistory } from "~/lib/entry-history.server";
import { formatCursor, loadChanges, parseCursor } from "~/lib/md/changes.server";
import { buildHistoryMarkdown } from "~/lib/md/history.server";
import { buildThreadMarkdown } from "~/lib/md/thread.server";
import { moveTopic, topicMoveOptions } from "~/lib/topic-move.server";
import { setVote } from "~/lib/votes.server";
import { ensureLanguageVillages, changeVillageMembership, topicVillage } from "~/lib/villages.server";
import { addMember, createTestDb } from "./helpers/db";
import { migrationStatements } from "./helpers/migrations";
import { parseBlocks, parseThreadBlocks } from "./helpers/md";
import { PG_MODE } from "./helpers/pg-test";

afterEach(() => vi.unstubAllEnvs());
const writer = "move_writer", reader = "move_reader";
const personal = `@${writer}`;
const langs = { displayLang: "en" as const, readLangs: [] };

async function setup() {
  vi.stubEnv("VILLAGES", "1");
  const db = await createTestDb();
  await ensureLanguageVillages(db, { ENABLED_LANGS: "en,ja" });
  for (const id of [writer, reader]) await addMember(db, id, id);
  const [club] = await db.insert(villages).values({ slug: "orchard", name: "Orchard", kind: "invite_public" }).returning();
  await db.insert(villageMembers).values({ villageId: club.id, userId: writer });
  const topic = await createTopic(db, writer, { title: "Garden", lang: "en", body: "A public post.", village: personal });
  if (!topic.ok) throw new Error(topic.error);
  const { id } = topic;
  const options = async () => (await topicMoveOptions(db, writer, id, langs))!;
  const move = async (to: string) => moveTopic(db, writer, id, (await options()).version, to);
  return { db, id, club, options, move };
}

it("places the existing discussion in the destination listing without republishing or editing it", async () => {
  const { db, id, club, options, move } = await setup();
  const reply = await createReply(db, reader, id, { body: "A public reply.", lang: "en" });
  if (!reply.ok) throw new Error(reply.error);
  expect(await setVote(db, reader, id, true)).toMatchObject({ ok: true });
  expect(await editEntry(db, writer, id, { title: "Garden notes", body: "Revised post." }, { kind: "topic" })).toMatchObject({ ok: true, changed: true });
  const topic = async () => (await db.select().from(entries).where(eq(entries.id, id)))[0];
  const stats = async () => (await db.select().from(topicListingStats).where(eq(topicListingStats.topicId, id)))[0];
  const before = await topic();
  const activity = await stats();
  await db.insert(translations).values({ entryId: id, field: "body", lang: "ja", kind: "human", text: "庭の記録。", sourceHash: before.sourceHash });
  const versions = (await readEntryHistory(db, id, null, null))!.versions;
  const following = await db.select().from(follows).orderBy(follows.userId);
  const initial = await options();
  expect(initial.choices.map(c => c.slug)).toEqual(["ja", "orchard"]);
  expect(await move("orchard")).toEqual({ ok: true });
  expect(await stats()).toEqual({ ...activity, villageId: club.id, insightfulCount: 1 });
  const current = await topic();
  expect(current).toMatchObject({ villageId: club.id, metaChangedAt: expect.any(Date), createdAt: before.createdAt,
    lastActivityAt: before.lastActivityAt, publishedAt: before.publishedAt, editedAt: before.editedAt, sourceHash: before.sourceHash });
  expect(await db.select().from(follows).orderBy(follows.userId)).toEqual(following);
  const md = await buildThreadMarkdown(db, id, { evidence: null, page: 1, lang: "ja", sentences: false, k: null });
  const blocks = parseThreadBlocks(md!);
  expect(blocks[0].fm).toMatchObject({ village: "orchard", id: `p-${id}`, insightful: 1 });
  expect(md).toContain("庭の記録。");
  expect(blocks.find(b => b.fm.id === `c-${reply.id}`)?.body).toContain("A public reply.");
  expect((await readEntryHistory(db, id, null, null))?.versions).toEqual(versions);

  // The author retains control after leaving, including returning to their personal village.
  await changeVillageMembership(db, writer, "orchard", "leave");
  expect(await move(personal)).toEqual({ ok: true });
  expect(await moveTopic(db, writer, id, initial.version, "ja")).toEqual({ ok: false, error: "conflict" });
  const history = await buildHistoryMarkdown(db, id, undefined, null, null);
  expect(parseBlocks(history!)[0].fm.village_moves).toEqual([
    { from: null, to: "orchard", timestamp: expect.any(String) },
    { from: "orchard", to: null, timestamp: expect.any(String) },
  ]);
  expect(history).not.toContain(writer);
  expect((await readEntryHistory(db, reply.id, null, null))?.moves).toEqual([]);
  vi.stubEnv("VILLAGES", "");
  expect(await buildHistoryMarkdown(db, id, undefined, null, null)).not.toContain("orchard");
});

it("reports a move once when a reader advances the change feed cursor", async () => {
  const { db, id, move } = await setup();
  const [post] = (await loadChanges(db, { since: null })).changes;
  expect(await move("orchard")).toEqual({ ok: true });
  const { changes } = await loadChanges(db, { since: null, cursor: { at: post.changedAt, id } });
  expect(changes).toMatchObject([{ id, kind: "edited" }]);
  const cursor = parseCursor(formatCursor({ at: changes[0].changedAt, id }));
  expect((await loadChanges(db, { since: null, cursor })).changes).toEqual([]);
});

it("rejects unavailable places, replies and hidden or deleted sources without leaving move records", async () => {
  const { db, id, club, options } = await setup();
  const { version } = await options();
  const reply = await createReply(db, writer, id, { body: "Reply", lang: "en" });
  if (!reply.ok) throw new Error(reply.error);
  expect(await moveTopic(db, writer, reply.id, version, "ja")).toMatchObject({ error: "not_found" });
  const [closed] = await db.insert(villages).values({ slug: "closed", name: "Closed", kind: "closed" }).returning();
  await db.insert(villageMembers).values({ villageId: closed.id, userId: writer });
  await db.update(villages).set({ endedAt: new Date() }).where(eq(villages.id, club.id));
  for (const slug of ["", personal, "en", "@move_reader", "closed", "orchard", "missing"]) {
    expect(await moveTopic(db, writer, id, version, slug)).toEqual({ ok: false, error: "village_required" });
  }
  for (const changes of [{ hiddenAt: new Date() }, { hiddenAt: null, deletedAt: new Date() }, { deletedAt: null, villageId: closed.id }]) {
    await db.update(entries).set(changes).where(eq(entries.id, id));
    expect(await topicMoveOptions(db, writer, id, langs)).toBeNull();
    expect(await moveTopic(db, writer, id, version, "ja")).toEqual({ ok: false, error: "not_found" });
  }
  expect(await db.select().from(topicMoves)).toEqual([]);
});

it("adds move history to existing discussions and permits writers from the previous version", async () => {
  const { db, id, move } = await setup();
  await db.execute("drop table topic_moves");
  const original = await db.select().from(entries);
  for (const statement of migrationStatements("topic_moves")) await db.execute(statement);
  expect(await db.select().from(entries)).toEqual(original);
  expect((await readEntryHistory(db, id, null, null))?.moves).toEqual([]);
  expect(await move("ja")).toEqual({ ok: true });
  expect(await createReply(db, reader, id, { body: "After upgrade", lang: "en" })).toMatchObject({ ok: true });
});

it.runIf(PG_MODE)("serializes a move with a simultaneous departure and competing moves", { tags: ["postgres"] }, async () => {
  const { db, id, options } = await setup();
  const { version } = await options();
  const { pending } = await db.transaction(async tx => {
    await tx.select({ id: profiles.userId }).from(profiles).where(eq(profiles.userId, writer)).for("update");
    const pending = moveTopic(db, writer, id, version, "orchard");
    void pending.catch(() => {});
    await vi.waitFor(async () => {
      const result = await db.execute(sql`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%profiles%'`) as { rows: unknown[] };
      expect(result.rows.length).toBeGreaterThan(0);
    }, { timeout: 5000, interval: 25 });
    await changeVillageMembership(tx, writer, "orchard", "leave");
    return { pending };
  });
  expect(await pending).toEqual({ ok: false, error: "village_required" });
  expect((await topicVillage(db, id))?.slug).toBe(personal);
  await changeVillageMembership(db, writer, "en", "join");
  const outcomes = await Promise.all(["en", "ja"].map(slug => moveTopic(db, writer, id, version, slug)));
  expect(outcomes).toEqual(expect.arrayContaining([{ ok: true }, { ok: false, error: "conflict" }]));
  expect(await db.select().from(topicMoves)).toHaveLength(1);
});
