import { getTableColumns, eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { addMember, createTestDb } from "./helpers/db";
import { createTopic, softDeleteEntry } from "~/lib/entries.server";
import { dailyReadingsQuery, viewedArticlesQuery } from "~/lib/article-metrics.server";
import { PG_MODE } from "./helpers/pg-test";
import { formatArticleReadingDisplay } from "~/lib/article-reading";
import { ensurePersonalVillage } from "~/lib/personal-villages.server";
import { entries, entryReadingCounts, entryReadingMetricState, profiles, readingCounts, villages } from "~/lib/db/schema";
import {
  articleReadingConcentrationQuery, articleReadingDisplay, articleReadingQuery, countReading, recordReading,
  topArticleReadings, topArticleReadingsQuery, villageArticleReadings, villageArticleReadingsQuery, weeklyReadings,
} from "~/lib/reading-counts.server";

const translated = { sourceLang: "ja", readLang: "en", isTranslated: true } as const;
const original = { sourceLang: "ja", readLang: "ja", isTranslated: false } as const;

it("atomically increments only anonymous UTC buckets and never stores identifying fields", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_source", "reading_source");
  const topic = await createTopic(db, "reading_source", { lang: "ja", title: "Reading fixture", body: "本文。" });
  if (!topic.ok) throw new Error(topic.error);
  const opts = { method: "browser" as const, display: translated, source: "ai" as const, now: new Date("2026-11-12T23:30:00Z") };
  await Promise.all([countReading(db, topic.id, opts), countReading(db, topic.id, opts)]);
  const rows = await db.select().from(readingCounts).where(eq(readingCounts.source, "ai"));
  expect(rows).toEqual([{ day: "2026-11-12", method: "browser", sourceLang: "ja", readLang: "en", source: "ai", count: 2, readCount: 0 }]);
  expect(Object.keys(getTableColumns(readingCounts)).sort()).toEqual(["count", "day", "method", "readCount", "readLang", "source", "sourceLang"]);
  expect(await db.select().from(entryReadingCounts)).toEqual([{ entryId: topic.id, day: "2026-11-12", method: "browser", isTranslated: true, count: 2, endCount: 0, readCount: 0 }]);
  expect(Object.keys(getTableColumns(entryReadingCounts)).sort()).toEqual(["count", "day", "endCount", "entryId", "isTranslated", "method", "readCount"]);
  const weekly = await weeklyReadings(db, new Date("2026-11-13T00:00:00Z"));
  expect(weekly.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(weekly.weeks.at(-1)).toMatchObject({ observed: true, opens: 2, reads: 0, translated: 0, pairs: [{ sourceLang: "ja", readLang: "en", count: 2 }] });
  expect(weekly.weeks[0].observed).toBe(false);
});
it("excludes authors, excluded members, hidden/deleted posts and closed villages", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_author", "reading_author");
  await addMember(db, "reading_excluded", "reading_excluded");
  await db.update(profiles).set({ reactionsExcludedAt: new Date() }).where(eq(profiles.userId, "reading_excluded"));
  const topic = await createTopic(db, "reading_author", { lang: "ja", title: "Private fixture", body: "本文。" });
  if (!topic.ok) throw new Error(topic.error);
  const opts = { method: "browser" as const, display: original };
  const end = { day: "2026-11-12", isTranslated: false };
  const confirm = await recordReading(db, topic.id, { ...opts, now: new Date(end.day) });
  if (!confirm) throw new Error("Missing open");
  for (const readerId of ["reading_author", "reading_excluded"]) {
    expect(await recordReading(db, topic.id, { end, readerId })).toBe(false);
    expect(await recordReading(db, topic.id, { confirm, readerId })).toBe(false);
  }
  await countReading(db, topic.id, { ...opts, readerId: "reading_author" });
  await countReading(db, topic.id, { ...opts, readerId: "reading_excluded" });
  await db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, topic.id));
  await countReading(db, topic.id, opts);
  expect(await recordReading(db, topic.id, { end })).toBe(false);
  expect(await recordReading(db, topic.id, { confirm })).toBe(false);
  await db.update(entries).set({ hiddenAt: null, deletedAt: new Date() }).where(eq(entries.id, topic.id));
  await countReading(db, topic.id, opts);
  expect(await recordReading(db, topic.id, { end })).toBe(false);
  expect(await recordReading(db, topic.id, { confirm })).toBe(false);
  const villageId = "1234567890abcdef1234567890abcdef";
  await db.insert(villages).values({ id: villageId, kind: "closed", name: "Closed", sourceLang: "ja" });
  await db.update(entries).set({ deletedAt: null, villageId }).where(eq(entries.id, topic.id));
  await countReading(db, topic.id, opts);
  expect(await recordReading(db, topic.id, { end })).toBe(false);
  expect(await recordReading(db, topic.id, { confirm })).toBe(false);
  expect((await db.select({ total: sql<number>`sum(${readingCounts.count})::int` }).from(readingCounts))[0].total).toBe(1);
  expect(await db.select().from(entryReadingCounts)).toMatchObject([{ count: 1, readCount: 0, endCount: 0 }]);
});
it("keeps machine methods separate and aggregates them without creating event records", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_tools", "reading_tools");
  const topic = await createTopic(db, "reading_tools", { lang: "ja", title: "Tools", body: "本文。" });
  if (!topic.ok) throw new Error(topic.error);
  for (const method of ["markdown", "api", "mcp", "ai_crawler"] as const) await countReading(db, topic.id, { method, display: translated, source: "ai" });
  const rows = await db.select().from(readingCounts);
  expect(rows.filter(row => row.count > 0).map(row => [row.method, row.source, row.count]).sort()).toEqual([
    ["ai_crawler", "none", 1], ["api", "none", 1], ["markdown", "none", 1], ["mcp", "none", 1],
  ]);
});

it("contains failures in count-only language resolution without logging their details", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_failure", "reading_failure");
  const topic = await createTopic(db, "reading_failure", { lang: "ja", title: "Failure", body: "本文。" });
  if (!topic.ok) throw new Error(topic.error);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(countReading(db, topic.id, { method: "ai_crawler", display: async () => { throw new Error("private IP and user agent"); } })).resolves.toEqual({ counted: false });
    expect(warn.mock.calls).toEqual([["[reading-counts] Could not count read"]]);
    expect((await db.select().from(readingCounts)).every(row => row.count === 0)).toBe(true);
  } finally { warn.mockRestore(); }
});

it("applies complementary suppression at the browser-view thresholds without rounding", () => {
  for (const [total, translated] of [[0, 0], [4, 0], [4, 4]]) expect(formatArticleReadingDisplay(total, translated)).toBeNull();
  for (const [total, translated] of [[5, 0], [5, 4], [6, 5], [9, 5], [42, 40], [42, 4]]) {
    expect(formatArticleReadingDisplay(total, translated)).toEqual({ total, translated: null });
  }
  for (const [total, translated] of [[5, 5], [10, 5], [42, 42], [42, 37]]) {
    expect(formatArticleReadingDisplay(total, translated)).toEqual({ total, translated });
  }
});

it("keeps the seeded timestamp after all article counts are removed and compares creation times within a UTC day", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_time", "reading_time");
  const [seed] = await db.select().from(entryReadingMetricState);
  expect(seed.startedAt).toBeInstanceOf(Date);
  const startedAt = new Date("2026-11-11T12:00:00Z");
  await db.update(entryReadingMetricState).set({ startedAt });
  const [before, at, after] = await db.insert(entries).values([
    new Date("2026-11-11T11:59:59Z"), startedAt, new Date("2026-11-11T12:00:01Z"),
  ].map(createdAt => ({ kind: "topic" as const, authorId: "reading_time", lang: "ja", body: "Reading fixture", createdAt }))).returning({ id: entries.id });
  await db.insert(entryReadingCounts).values([before, at, after].map(({ id }) => ({
    entryId: id, day: "2026-11-11", method: "browser" as const, isTranslated: false, count: 42,
  })));
  for (const [id, since] of [[before.id, "2026-11-11"], [at.id, null], [after.id, null]] as const) {
    expect(await articleReadingDisplay(db, id)).toEqual({ total: 42, translated: null, since });
  }
  await db.delete(entryReadingCounts);
  expect(await articleReadingDisplay(db, before.id)).toBeNull();
  expect(await db.select().from(entryReadingMetricState)).toEqual([{ id: 1, startedAt, endStartedOn: seed.endStartedOn, readStartedOn: seed.readStartedOn }]);
});

it("preserves the original-or-translated fact even when both site-wide languages share one bucket", async () => {
  vi.stubEnv("ENABLED_LANGS", "ja,en");
  try {
    const db = await createTestDb();
    await addMember(db, "reading_other", "reading_other");
    const [topic] = await db.insert(entries).values({ kind: "topic", authorId: "reading_other", lang: "other", body: "Other source." }).returning();
    expect(await countReading(db, topic.id, { method: "browser", display: { sourceLang: "other", readLang: "de", isTranslated: true } })).toEqual({ counted: true });
    await db.update(entries).set({ lang: "de" }).where(eq(entries.id, topic.id));
    expect(await countReading(db, topic.id, { method: "browser", display: { sourceLang: "de", readLang: "de", isTranslated: false } })).toEqual({ counted: true });
    expect((await db.select().from(readingCounts)).filter(row => row.count)).toEqual([
      { day: new Date().toISOString().slice(0, 10), method: "browser", sourceLang: "other", readLang: "other", source: "none", count: 2, readCount: 0 },
    ]);
    expect((await db.select().from(entryReadingCounts)).map(row => row.isTranslated).sort()).toEqual([false, true]);
  } finally { vi.unstubAllEnvs(); }
});

it.skipIf(!PG_MODE).each(["author deletes", "moderator hides", "village becomes private"])(
  "checks visibility after a concurrent writer commits when the %s", { tags: ["postgres"] }, async change => {
    const db = await createTestDb();
    await addMember(db, "reading_race", "reading_race");
    const [village] = await db.insert(villages).values({ kind: "open", slug: "reading-race" }).returning();
    const [topic] = await db.insert(entries).values({
      kind: "topic", authorId: "reading_race", lang: "ja", body: "Reading fixture",
      villageId: village.id,
    }).returning();
    const opts = { method: "browser" as const, display: original };
    expect(await countReading(db, topic.id, opts)).toEqual({ counted: true });
    let changed!: () => void, release!: () => void;
    const inside = new Promise<void>(resolve => { changed = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writer = db.transaction(async tx => {
      if (change === "author deletes") await softDeleteEntry(tx, topic.id);
      else if (change === "moderator hides") await tx.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, topic.id));
      else await tx.update(villages).set({ kind: "closed" }).where(eq(villages.id, village.id));
      changed();
      await gate;
    });
    await Promise.race([inside, writer]);
    const reader = countReading(db, topic.id, opts);
    try {
      await expect.poll(async () => {
        const result = await db.execute(sql`select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`) as { rows: { waiting: number }[] };
        return result.rows[0].waiting;
      }).toBe(1);
      if (change !== "village becomes private") {
        // The waiting count must not keep a share lock on the village.
        await db.execute(sql`select id from ${villages} where id = ${village.id} for no key update nowait`);
      }
    } finally {
      release();
      await writer;
      await reader;
    }
    expect(await reader).toEqual({ counted: false });
    expect(await articleReadingDisplay(db, topic.id)).toBeNull();
    expect((await topArticleReadings(db, new Date())).articles).toEqual([]);
    expect((await db.select().from(readingCounts)).filter(row => row.count).map(row => row.count)).toEqual([1]);
    expect((await db.select().from(entryReadingCounts)).map(row => row.count)).toEqual(change === "author deletes" ? [] : [1]);
  },
);

it("excludes hidden, deleted, private, zero-count and out-of-window articles before ranking 50 rows", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_rank", "reading_rank");
  const [village] = await db.insert(villages).values({ kind: "closed" }).returning();
  const seed = { kind: "topic", authorId: "reading_rank", lang: "ja", body: "Headline from body." } as const;
  const now = new Date("2026-11-21T00:05:00Z");
  const [hidden, deleted, closed, old, future, zero, onlyTools, rankFirst, rankSecond, ...rest] = await db.insert(entries).values([
    { ...seed, hiddenAt: now }, { ...seed, deletedAt: now }, { ...seed, villageId: village.id },
    ...Array.from({ length: 56 }, () => seed),
  ]).returning();
  const day = "2026-10-23";
  await db.update(entryReadingMetricState).set({ readStartedOn: day });
  const readings = (entryId: number, method: typeof entryReadingCounts.$inferInsert.method, count: number, date = day, isTranslated = false) => ({
    entryId, method, day: date, count, isTranslated,
  });
  await db.insert(entryReadingCounts).values([
    ...[hidden, deleted, closed].map(row => readings(row.id, "browser", 800)),
    readings(old.id, "browser", 800, "2026-10-22"), readings(future.id, "browser", 800, "2026-11-22"), readings(zero.id, "browser", 0),
    readings(rankFirst.id, "browser", 3, "2026-11-21", true), readings(rankFirst.id, "browser", 1), readings(rankFirst.id, "api", 4),
    { ...readings(rankSecond.id, "browser", 4), readCount: 4 }, readings(rankSecond.id, "mcp", 3),
    readings(onlyTools.id, "ai_crawler", 30),
    ...rest.map(row => readings(row.id, "browser", 1)),
  ]);
  const result = await topArticleReadings(db, now);
  expect(result).toMatchObject({ start: day, end: "2026-11-21" });
  expect(result.concentration).toEqual({
    publicArticles: 56, readArticles: 52, totalBrowser: 58, topCount: 6, topBrowser: 12, topShare: 12 / 58,
  });
  expect(result.articles).toHaveLength(50);
  expect(result.articles[0]).toMatchObject({ id: rankFirst.id, title: "Headline from body.", browser: 4, translated: 3, api: 4 });
  expect(result.articles[1]).toMatchObject({ id: rankSecond.id, browser: 4, translated: 0, mcp: 3, readCount: 4, readViews: 4 });
  expect(result.articles.slice(2).map(row => row.id)).toEqual(rest.slice(-48).reverse().map(row => row.id));
});

it("measures browser coverage and shows the top share starting at ten articles", async () => {
  const db = await createTestDb();
  const now = new Date("2026-11-21T23:59:59Z");
  const metrics = async () => (await topArticleReadings(db, now)).concentration;
  const withheld = { topCount: null, topBrowser: null, topShare: null };
  expect(await metrics()).toEqual({ publicArticles: 0, readArticles: 0, totalBrowser: 0, ...withheld });

  await addMember(db, "breadth_author", "breadth_author");
  const topic = { kind: "topic", authorId: "breadth_author", lang: "en", title: "Breadth fixture", body: "An article." } as const;
  const articles = await db.insert(entries).values(Array.from({ length: 15 }, () => topic)).returning({ id: entries.id });
  const day = "2026-11-21";
  const toolMethods = ["markdown", "api", "mcp", "ai_crawler"] as const;
  await db.insert(entryReadingCounts).values(toolMethods.map((method, i) => ({
    entryId: articles[i + 11].id, day, method, isTranslated: true, count: 99,
  })));
  expect(await metrics()).toEqual({ publicArticles: 15, readArticles: 0, totalBrowser: 0, ...withheld });

  const browserCounts = [10, 10, 10, 3, 3, 3, 3, 3, 3, 4, 4].map((count, i) => ({
    entryId: articles[i].id, day, method: "browser" as const, isTranslated: false, count,
  }));
  await db.insert(entryReadingCounts).values(browserCounts.slice(0, 9));
  expect(await metrics()).toEqual({ publicArticles: 15, readArticles: 9, totalBrowser: 48, ...withheld });
  await db.insert(entryReadingCounts).values(browserCounts[9]);
  expect(await metrics()).toEqual({ publicArticles: 15, readArticles: 10, totalBrowser: 52, topCount: 1, topBrowser: 10, topShare: 10 / 52 });
  await db.insert(entryReadingCounts).values(browserCounts[10]);
  expect(await metrics()).toEqual({ publicArticles: 15, readArticles: 11, totalBrowser: 56, topCount: 2, topBrowser: 20, topShare: 20 / 56 });
});

it("groups reads by current public village and combines personal villages", async () => {
  const db = await createTestDb();
  const day = "2026-10-23";
  const end = "2026-11-21";
  const breakdown = () => villageArticleReadings(db, day, end);
  const endedAt = new Date("2026-11-01T00:00:00Z");
  await addMember(db, "village_reader_a", "village_reader_a");
  await addMember(db, "village_reader_b", "village_reader_b");
  const [open, invite, language, ended, closed, destination, unlisted] = await db.insert(villages).values([
    { kind: "open", slug: "alpha", name: "Alpha" },
    { kind: "invite_public", slug: "beta", name: "Beta" },
    { kind: "open", slug: "ja", language: "ja", system: true },
    { kind: "open", slug: "ended", name: "Ended", endedAt },
    { kind: "closed", slug: "closed", name: "Closed" },
    { kind: "open", slug: "destination", name: "Destination" },
    { kind: "invite_public", name: "Unlisted" },
  ]).returning();
  const personalA = await ensurePersonalVillage(db, "village_reader_a");
  const personalB = await ensurePersonalVillage(db, "village_reader_b");
  const topic = { kind: "topic", authorId: "village_reader_a", lang: "en", body: "Village fixture." } as const;
  const [original, translated, byInvite, byLanguage, inEnded, firstPersonal, otherPersonal, unassigned, stale, zero, ...excluded] =
    await db.insert(entries).values([
      { ...topic, villageId: open.id }, { ...topic, villageId: open.id },
      { ...topic, villageId: invite.id }, { ...topic, villageId: language.id }, { ...topic, villageId: ended.id },
      { ...topic, villageId: personalA.id }, { ...topic, villageId: personalB.id, authorId: "village_reader_b" },
      topic, { ...topic, villageId: destination.id }, { ...topic, villageId: destination.id },
      { ...topic, villageId: closed.id }, { ...topic, villageId: unlisted.id },
      { ...topic, villageId: open.id, hiddenAt: endedAt }, { ...topic, villageId: open.id, deletedAt: endedAt },
    ]).returning({ id: entries.id });
  const reads = ({ id }: { id: number }, count: number, method: typeof entryReadingCounts.$inferInsert.method = "browser",
    date = day, isTranslated = false) => ({ entryId: id, count, method, day: date, isTranslated });
  await db.insert(entryReadingCounts).values([
    reads(original, 5), reads(original, 1, "markdown", day, true), reads(original, 1, "api"),
    reads(translated, 3, "browser", end, true), reads(byInvite, 8), reads(byInvite, 2, "mcp"),
    reads(byLanguage, 8), reads(byLanguage, 3, "ai_crawler"), reads(inEnded, 6),
    reads(firstPersonal, 4), reads(otherPersonal, 3),
    reads(stale, 999, "browser", "2026-10-22"), reads(stale, 999, "browser", "2026-11-22"), reads(zero, 0),
    ...excluded.map(entry => reads(entry, 999)),
  ]);
  const noReads = { translated: 0, markdown: 0, api: 0, mcp: 0, crawler: 0 };
  const shared = { kind: "shared", systemLang: null, articles: 1, ...noReads };
  const expected = [
    { ...shared, slug: "ja", name: "", systemLang: "ja", browser: 8, crawler: 3 },
    { ...shared, slug: "alpha", name: "Alpha", articles: 2, browser: 8, translated: 3, markdown: 1, api: 1 },
    { ...shared, slug: "beta", name: "Beta", browser: 8, mcp: 2 },
    { ...shared, kind: "personal", slug: null, name: "", articles: 2, browser: 7 },
    { ...shared, slug: "ended", name: "Ended", browser: 6 },
  ];
  expect(await breakdown()).toEqual(expected);

  await db.insert(entryReadingCounts).values(reads(unassigned, 12, "api"));
  const none = { ...shared, kind: "none", slug: null, name: "", browser: 0, api: 12 };
  expect(await breakdown()).toEqual([...expected, none]);
  await db.update(entries).set({ villageId: destination.id }).where(eq(entries.id, original.id));
  expect(await breakdown()).toEqual([
    expected[0], expected[2], expected[3], expected[4],
    { ...shared, slug: "destination", name: "Destination", browser: 5, markdown: 1, api: 1 },
    { ...shared, slug: "alpha", name: "Alpha", browser: 3, translated: 3 }, none,
  ]);
});

it.skipIf(!PG_MODE)("uses the article and recent-day indexes with selective filters on real PostgreSQL", { tags: ["postgres"] }, async () => {
  const db = await createTestDb();
  await addMember(db, "reading_plan", "reading_plan");
  const topics = await db.insert(entries).values(Array.from({ length: 120 }, () => ({
    kind: "topic" as const, authorId: "reading_plan", lang: "ja", body: "Plan fixture.",
  }))).returning({ id: entries.id });
  await db.execute(sql`insert into ${entryReadingCounts} (entry_id, day, method, is_translated, count)
    select id, date '2026-11-21' - age, 'browser', false, 1
    from ${entries} cross join generate_series(0, 729) as age`);
  await db.execute(sql`analyze ${entryReadingCounts}`);
  const start = "2026-10-23";
  const end = "2026-11-21";
  const recentIndex = "entry_reading_counts_day_entry_idx";
  for (const [name, query, index] of [
    ["Article reading display", articleReadingQuery(db, topics[0].id), "entry_reading_counts_entry_id_day_method_is_translated_pk"],
    ["Articles by views", viewedArticlesQuery(db, { start, end, order: "most", q: "" }, false, undefined, 31), recentIndex],
    ["Daily counts", dailyReadingsQuery(db, topics[0].id, start, end), "entry_reading_counts_entry_id_day_method_is_translated_pk"],
    ["Top articles", topArticleReadingsQuery(db, start, end), recentIndex],
    ["Reading concentration", articleReadingConcentrationQuery(db, start, end), recentIndex],
    ["Reads by village", villageArticleReadingsQuery(db, start, end), recentIndex],
  ] as const) {
    const result = await db.execute(sql`explain (analyze, buffers) ${query.getSQL()}`) as { rows: { "QUERY PLAN": string }[] };
    const plan = result.rows.map(row => row["QUERY PLAN"]).join("\n");
    expect(plan, name).toContain(index);
    expect(plan, name).not.toMatch(/Seq Scan on entry_reading_counts/);
  }
});

it("uses the original UTC day for late ends and only measured browser views for the share", async () => {
  const db = await createTestDb();
  await addMember(db, "reading_days", "reading_days");
  const [topic] = await db.insert(entries).values({ kind: "topic", authorId: "reading_days", lang: "ja", body: "Fixture" }).returning();
  const day = "2026-11-11";
  await db.update(entryReadingMetricState).set({ endStartedOn: day });
  await db.insert(entryReadingCounts).values([
    { entryId: topic.id, day: "2026-11-10", method: "browser", isTranslated: false, count: 30 },
    { entryId: topic.id, day, method: "api", isTranslated: true, count: 80 },
    { entryId: topic.id, day, method: "browser", isTranslated: false, count: 2 },
  ]);
  const end = await recordReading(db, topic.id, { method: "browser", display: translated, now: new Date("2026-11-11T23:59:59Z") });
  if (!end) throw new Error("Missing browser read");
  const results = await Promise.all([recordReading(db, topic.id, { end }), recordReading(db, topic.id, { end })]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const { articles } = await topArticleReadings(db, new Date("2026-11-12T00:01:00Z"));
  expect(articles).toMatchObject([{ browser: 33, translated: 1, endCount: 1, endViews: 3 }]);
  expect((await db.select().from(entryReadingCounts)).filter(row => row.endCount)).toEqual([
    { entryId: topic.id, day, method: "browser", isTranslated: true, count: 1, endCount: 1, readCount: 0 },
  ]);
  expect((await db.select().from(readingCounts)).filter(row => row.count)).toMatchObject([{ count: 1 }]);
});

it("caps concurrent confirmations on the opening day and rolls back either unmatched bucket", async () => {
  const db = await createTestDb();
  await addMember(db, "read_limit", "read_limit");
  const [topic] = await db.insert(entries).values({ kind: "topic", authorId: "read_limit", lang: "ja", body: "Fixture" }).returning();
  const day = "2026-09-29";
  const opts = { method: "browser" as const, display: translated, source: "ai" as const };
  const confirm = await recordReading(db, topic.id, { ...opts, now: new Date(day + "T23:59:59Z") });
  if (!confirm) throw new Error("Missing open");
  await recordReading(db, topic.id, { ...opts, now: new Date("2026-09-30T00:00:01Z") });
  const report = () => recordReading(db, topic.id, { confirm });
  const results = await Promise.all(Array.from({ length: 8 }, report));
  expect(results.filter(Boolean)).toHaveLength(1);
  const site = () => db.select().from(readingCounts).where(eq(readingCounts.source, "ai")).orderBy(readingCounts.day);
  const article = () => db.select().from(entryReadingCounts).orderBy(entryReadingCounts.day);
  for (const rows of [await site(), await article()]) expect(rows).toMatchObject([
    { day, count: 1, readCount: 1 }, { day: "2026-09-30", count: 1, readCount: 0 },
  ]);
  await db.update(readingCounts).set({ count: 2 }).where(eq(readingCounts.day, day));
  expect(await report()).toBe(false);
  expect((await site())[0].readCount).toBe(1);
  await db.update(readingCounts).set({ count: 1 }).where(eq(readingCounts.day, day));
  await db.update(entryReadingCounts).set({ count: 2 }).where(eq(entryReadingCounts.day, day));
  expect(await report()).toBe(false);
  expect((await article())[0].readCount).toBe(1);
});

it("uses only measured opens for weekly and source shares in the partial first week", async () => {
  const db = await createTestDb();
  await db.update(entryReadingMetricState).set({ readStartedOn: "2026-10-28" });
  const bucket = { method: "browser" as const, source: "search" as const, sourceLang: "ja" as const, readLang: "en" as const };
  await db.insert(readingCounts).values([
    { ...bucket, day: "2026-10-25", count: 12 },
    { ...bucket, day: "2026-10-26", count: 100 },
    { ...bucket, day: "2026-10-28", count: 10, readCount: 3 },
    { ...bucket, day: "2026-10-29", count: 2, readCount: 1 },
    { ...bucket, day: "2026-10-30", source: "none", readLang: "ja", count: 8, readCount: 1 },
    { ...bucket, day: "2026-10-30", source: "none", method: "api", count: 10 },
  ]);
  const { weeks } = await weeklyReadings(db, new Date("2026-11-02T00:00:00Z"));
  expect(weeks.at(-3)).toMatchObject({ observed: true, opens: 12, readObserved: false, rate: null });
  const week = weeks.at(-2)!;
  expect(week).toMatchObject({ week: "2026-10-26", opens: 120, readObserved: true, reads: 5, readViews: 20, translated: 4, rate: 0.25 });
  expect(week.sources.find(item => item.source === "search")).toMatchObject({ reads: 4, readViews: 12, rate: 1 / 3 });
  expect(week.sources.find(item => item.source === "none")).toMatchObject({ reads: 1, readViews: 8, rate: 1 / 8 });
  expect(weeks.at(-1)).toMatchObject({ readObserved: true, reads: 0, readViews: 0, rate: null });
});
