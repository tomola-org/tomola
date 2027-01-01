import { isEnabledLang } from "./enabled-langs.server";
import { and, count, desc, eq, gt, gte, isNull, lte, sql, type SQLWrapper } from "drizzle-orm";
import type { Db, Tx } from "./db/client.server";
import { entries, entryReadingCounts, entryReadingMetricState, profiles, readingCounts, villages } from "./db/schema";
import type { SourceLang } from "./languages";
import { observationWeeks } from "./metrics.server";
import { publicTopicPlace } from "./visibility.server";
import { READING_METHODS, READING_SOURCES, type ReadingMethod, type ReadingSource } from "./reading-sources.server";
import { formatArticleReadingDisplay } from "./article-reading";
import { isDeletedIdentity } from "./deleted-member";
import { headlineFromBody } from "./headline.server";
import type { DisplayInput } from "./entry-display.server";
import type { OpenBucket, ReadingBucket, ReadingDisplay } from "./reading-mark.server";

const bucketLang = (lang: string): SourceLang => isEnabledLang(lang) ? lang : "other";
export const publicArticle = () => and(eq(entries.kind, "topic"), isNull(entries.deletedAt), isNull(entries.hiddenAt), publicTopicPlace());
export const utcDay = (date: Date) => date.toISOString().slice(0, 10);

const topicLockBusy = Symbol("topic reading lock busy");
const visibilityWriterFinished = Symbol("topic visibility writer finished");

async function waitForTopicWriter(db: Db, topicId: number) {
  // Roll back the wait savepoint so the lock also releases for a caller already in a transaction.
  try {
    await db.transaction(async tx => {
      await tx.select({ id: entries.id }).from(entries).where(eq(entries.id, topicId)).for("share");
      throw visibilityWriterFinished;
    });
  } catch (error) {
    if (error !== visibilityWriterFinished) throw error;
  }
}

type ReadingOptions = {
  method: ReadingMethod;
  display: ReadingDisplay | ((tx: Tx, topic: DisplayInput) => Promise<ReadingDisplay>);
  source?: ReadingSource;
  readerId?: string | null;
  now?: Date;
};

export async function countReading(db: Db, topicId: number, opts: ReadingOptions) {
  return { counted: !!await recordReading(db, topicId, opts) };
}

const articleBucketFull = Symbol("no matching article open");
type FollowUp = ({ end: ReadingBucket } | { confirm: OpenBucket }) & { readerId?: string | null };

// The reader is used only for eligibility. Both counters store aggregates.
export function recordReading(db: Db, topicId: number, opts: ReadingOptions): Promise<OpenBucket | false>;
export function recordReading(db: Db, topicId: number, opts: FollowUp): Promise<ReadingBucket | false>;
export async function recordReading(db: Db, topicId: number, opts: ReadingOptions | FollowUp): Promise<ReadingBucket | false> {
  const write = () => db.transaction(async tx => {
    const [place] = await tx.select({ villageId: entries.villageId }).from(entries).where(eq(entries.id, topicId));
    if (!place) return false;
    // A fresh statement checks publicity after any village update has committed.
    // Posting can already hold a referenced topic when it locks the village.
    if (place.villageId !== null) {
      await tx.select({ id: villages.id }).from(villages).where(eq(villages.id, place.villageId)).for("share");
    }
    const [topic] = await tx.select({
      id: entries.id, lang: entries.lang, sourceHash: entries.sourceHash, authorId: entries.authorId, villageId: entries.villageId,
    }).from(entries).where(and(eq(entries.id, topicId), publicArticle())).for("share", place.villageId === null ? undefined : { noWait: true }).catch(error => {
      const cause: unknown = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === "object" && "code" in cause && cause.code === "55P03") throw topicLockBusy;
      throw error;
    });
    // SHARE conflicts with NO KEY UPDATE and remains compatible with other reads and reply FK checks.
    if (!topic || topic.villageId !== place.villageId) return false;

    const readerId = isDeletedIdentity(opts.readerId) ? null : opts.readerId;
    if (readerId) {
      if (readerId === topic.authorId) return false;
      const [reader] = await tx.select({ excluded: profiles.reactionsExcludedAt }).from(profiles).where(eq(profiles.userId, readerId));
      if (!reader || reader.excluded) return false;
    }

    if ("confirm" in opts) {
      const { day, sourceLang, readLang, source, isTranslated } = opts.confirm;
      // As for opens, lock the site bucket first. Each conditional update
      // rechecks its limit after waiting for any concurrent writer.
      const [site] = await tx.update(readingCounts)
        .set({ readCount: sql`${readingCounts.readCount} + 1` })
        .where(and(eq(readingCounts.day, day), eq(readingCounts.method, "browser"),
          eq(readingCounts.sourceLang, sourceLang), eq(readingCounts.readLang, readLang),
          eq(readingCounts.source, source), gt(readingCounts.count, readingCounts.readCount)))
        .returning({ day: readingCounts.day });
      if (!site) return false;
      const [article] = await tx.update(entryReadingCounts)
        .set({ readCount: sql`${entryReadingCounts.readCount} + 1` })
        .where(and(eq(entryReadingCounts.entryId, topicId), eq(entryReadingCounts.day, day), browserRead,
          eq(entryReadingCounts.isTranslated, isTranslated), gt(entryReadingCounts.count, entryReadingCounts.readCount)))
        .returning({ day: entryReadingCounts.day });
      if (!article) throw articleBucketFull; // Roll back the site increment too.
      return opts.confirm;
    }
    if ("end" in opts) {
      const { day, isTranslated } = opts.end;
      const [updated] = await tx.update(entryReadingCounts)
        .set({ endCount: sql`${entryReadingCounts.endCount} + 1` })
        .where(and(eq(entryReadingCounts.entryId, topicId), eq(entryReadingCounts.day, day), browserRead,
          eq(entryReadingCounts.isTranslated, isTranslated), gt(entryReadingCounts.count, entryReadingCounts.endCount)))
        .returning({ day: entryReadingCounts.day });
      return updated ? opts.end : false;
    }
    const display = typeof opts.display === "function"
      ? await opts.display(tx, { ...topic, lang: topic.lang as SourceLang, kind: "topic" })
      : opts.display;
    const day = utcDay(opts.now ?? new Date());
    const { method } = opts;
    const bucket = {
      day, sourceLang: bucketLang(display.sourceLang), readLang: bucketLang(display.readLang),
      source: method === "browser" ? opts.source ?? "none" : "none" as const,
    };
    await tx.insert(readingCounts).values({ ...bucket, method, count: 1 }).onConflictDoUpdate({
      target: [readingCounts.day, readingCounts.method, readingCounts.sourceLang, readingCounts.readLang, readingCounts.source],
      set: { count: sql`${readingCounts.count} + 1` },
    });
    await tx.insert(entryReadingCounts).values({ entryId: topicId, day, method, isTranslated: display.isTranslated, count: 1 })
      .onConflictDoUpdate({
        target: [entryReadingCounts.entryId, entryReadingCounts.day, entryReadingCounts.method, entryReadingCounts.isTranslated],
        set: { count: sql`${entryReadingCounts.count} + 1` },
      });
    return { ...bucket, isTranslated: display.isTranslated };
  });
  try {
    try { return await write(); }
    catch (error) {
      if (error !== topicLockBusy) throw error;
      // Wait without a village lock, then recheck both rows in a new write transaction.
      await waitForTopicWriter(db, topicId);
      return await write();
    }
  } catch (error) {
    if (error === articleBucketFull) return false;
    // Never attach the exception: database errors may contain identifying values.
    console.warn("[reading-counts] Could not count read");
    return false;
  }
}

export const browserRead = eq(entryReadingCounts.method, "browser");
const sumArticleReads = (filter = sql`true`) => sql<number>`coalesce(sum(${entryReadingCounts.count}) filter (where ${filter}), 0)`.mapWith(Number);
const metricStart = () => sql<Date>`(select ${entryReadingMetricState.startedAt} from ${entryReadingMetricState} where ${entryReadingMetricState.id} = 1)`.mapWith(entryReadingMetricState.startedAt);

export function articleReadingQuery(db: Db, topicId: number) {
  return db.select({
    total: sumArticleReads(),
    translated: sumArticleReads(sql`${entryReadingCounts.isTranslated}`),
    createdAt: entries.createdAt,
    startedAt: metricStart(),
  }).from(entryReadingCounts).innerJoin(entries, eq(entries.id, entryReadingCounts.entryId))
    .where(and(eq(entryReadingCounts.entryId, topicId), browserRead, publicArticle())).groupBy(entries.id);
}

export async function articleReadingDisplay(db: Db, topicId: number) {
  const [row] = await articleReadingQuery(db, topicId);
  if (!row) return null;
  const display = formatArticleReadingDisplay(row.total, row.translated);
  return display && { ...display, since: row.startedAt && row.createdAt < row.startedAt ? utcDay(row.startedAt) : null };
}

export const recentPositiveReads = (start: string, end: string) => and(
  gte(entryReadingCounts.day, start), lte(entryReadingCounts.day, end), gt(entryReadingCounts.count, 0),
);

const readStart = sql`(select ${entryReadingMetricState.readStartedOn} from ${entryReadingMetricState} where ${entryReadingMetricState.id} = 1)`;

export function articleTotals() {
  const readMeasured = sql`${browserRead} and ${entryReadingCounts.day} >= ${readStart}`;
  const measured = sql`${browserRead} and ${entryReadingCounts.day} >=
    (select ${entryReadingMetricState.endStartedOn} from ${entryReadingMetricState} where ${entryReadingMetricState.id} = 1)`;
  const methodTotal = (method: ReadingMethod) => sumArticleReads(eq(entryReadingCounts.method, method));
  return {
    readCount: sql<number>`coalesce(sum(${entryReadingCounts.readCount}) filter (where ${readMeasured}), 0)`.mapWith(Number).as("read_count"),
    readViews: sumArticleReads(readMeasured).as("read_views"),
    endCount: sql<number>`coalesce(sum(${entryReadingCounts.endCount}) filter (where ${measured}), 0)`.mapWith(Number).as("end_count"),
    endViews: sumArticleReads(measured).as("end_views"),
    browser: sumArticleReads(browserRead).as("browser"),
    translated: sumArticleReads(sql`${browserRead} and ${entryReadingCounts.isTranslated}`).as("translated"),
    markdown: methodTotal("markdown").as("markdown"),
    api: methodTotal("api").as("api"),
    mcp: methodTotal("mcp").as("mcp"),
    crawler: methodTotal("ai_crawler").as("crawler"),
  };
}

function recentArticleReadings(db: Db, start: string, end: string) {
  return db.select({
    entryId: entryReadingCounts.entryId,
    total: sumArticleReads().as("total"),
    ...articleTotals(),
  }).from(entryReadingCounts)
    .where(recentPositiveReads(start, end))
    .groupBy(entryReadingCounts.entryId).as("recent");
}

export const articleHeading = {
  id: entries.id, title: entries.title,
  body: sql<string | null>`case when ${entries.title} is null then left(${entries.body}, 1024) end`,
};

export async function withArticleTitle<T extends { title: string | null; body: string | null }>({ title, body, ...row }: T) {
  return { ...row, title: title ?? await headlineFromBody(body ?? "") };
}

export function topArticleReadingsQuery(db: Db, start: string, end: string) {
  const counted = recentArticleReadings(db, start, end);
  return db.select({
    ...articleHeading,
    browser: counted.browser, translated: counted.translated, markdown: counted.markdown,
    api: counted.api, mcp: counted.mcp, crawler: counted.crawler,
    readCount: counted.readCount, readViews: counted.readViews,
    endCount: counted.endCount, endViews: counted.endViews,
  }).from(counted).innerJoin(entries, eq(entries.id, counted.entryId)).where(publicArticle())
    .orderBy(desc(counted.browser), desc(counted.total), desc(entries.id)).limit(50);
}

export type ArticleReadingConcentration = {
  publicArticles: number;
  readArticles: number;
  totalBrowser: number;
  topCount: number | null;
  topBrowser: number | null;
  topShare: number | null;
};

export function articleReadingConcentrationQuery(db: Db, start: string, end: string) {
  const counted = db.select({
    entryId: entryReadingCounts.entryId,
    browser: sumArticleReads().as("browser"),
  }).from(entryReadingCounts).where(and(recentPositiveReads(start, end), browserRead))
    .groupBy(entryReadingCounts.entryId).as("recent_browser");
  const ranked = db.select({
    browser: counted.browser,
    rank: sql`row_number() over (order by ${counted.browser} desc, ${counted.entryId} desc)`.as("rank"),
    topCount: sql<number | null>`case when count(*) over () >= 10 then ceil(count(*) over () / 10.0) end`.mapWith(Number).as("top_count"),
  }).from(counted).innerJoin(entries, eq(entries.id, counted.entryId)).where(publicArticle()).as("ranked");
  const totals = db.select({
    readArticles: count().as("read_articles"),
    totalBrowser: sql<number>`coalesce(sum(${ranked.browser}), 0)`.mapWith(Number).as("total_browser"),
    topCount: sql<number | null>`max(${ranked.topCount})`.mapWith(Number).as("top_count"),
    topBrowser: sql<number | null>`sum(${ranked.browser}) filter (where ${ranked.rank} <= ${ranked.topCount})`.mapWith(Number).as("top_browser"),
  }).from(ranked).as("totals");
  const publicArticles = db.select({ total: count() }).from(entries).where(publicArticle());
  return db.select({
    publicArticles: sql<number>`(${publicArticles})`.mapWith(Number),
    readArticles: totals.readArticles,
    totalBrowser: totals.totalBrowser,
    topCount: totals.topCount,
    topBrowser: totals.topBrowser,
    topShare: sql<number | null>`${totals.topBrowser} / nullif(${totals.totalBrowser}, 0)`.mapWith(Number),
  }).from(totals);
}

export async function articleReadingConcentration(db: Db, start: string, end: string): Promise<ArticleReadingConcentration> {
  const [row] = await articleReadingConcentrationQuery(db, start, end);
  return row;
}

export function villageArticleReadingsQuery(db: Db, start: string, end: string) {
  const counted = recentArticleReadings(db, start, end);
  // The public-place predicate leaves only shared villages, personal villages and unassigned articles.
  const kind = sql<"shared" | "personal" | "none">`case
    when ${entries.villageId} is null then 'none'
    when ${villages.kind} = 'personal' then 'personal'
    else 'shared' end`;
  const name = sql<string>`coalesce(${villages.name}, '')`;
  const sum = (column: SQLWrapper) => sql<number>`sum(${column})`.mapWith(Number);
  return db.select({
    kind, slug: villages.slug, name, systemLang: villages.language,
    articles: count(),
    browser: sum(counted.browser), translated: sum(counted.translated), markdown: sum(counted.markdown),
    api: sum(counted.api), mcp: sum(counted.mcp), crawler: sum(counted.crawler),
  }).from(counted).innerJoin(entries, eq(entries.id, counted.entryId))
    .leftJoin(villages, eq(entries.villageId, villages.id)).where(publicArticle())
    .groupBy(kind, villages.slug, name, villages.language)
    .orderBy(desc(sum(counted.browser)), desc(sum(counted.total)), kind, villages.slug);
}

export function villageArticleReadings(db: Db, start: string, end: string) {
  return villageArticleReadingsQuery(db, start, end).execute();
}

export type VillageArticleReadingRow = Awaited<ReturnType<typeof villageArticleReadings>>[number];

export async function topArticleReadings(db: Db, now: Date, opts?: { includeVillages?: boolean }) {
  const start = utcDay(new Date(now.getTime() - 29 * 86400_000));
  const end = utcDay(now);
  const [rows, [state], concentration, villages] = await Promise.all([
    topArticleReadingsQuery(db, start, end), db.select().from(entryReadingMetricState),
    articleReadingConcentration(db, start, end),
    opts?.includeVillages === false ? null : villageArticleReadings(db, start, end),
  ]);
  const articles = await Promise.all(rows.map(withArticleTitle));
  return { start, end, startedAt: state?.startedAt ?? null, endStartedOn: state.endStartedOn, readStartedOn: state.readStartedOn, articles, concentration, villages };
}

export async function cumulativeReadings(db: Db, now: Date) {
  const measured = sql`${readingCounts.day} >= ${readStart}`;
  const sumReads = (filter = measured) => sql<number>`coalesce(sum(${readingCounts.readCount}) filter (where ${filter}), 0)`.mapWith(Number);
  const buckets = await db.select({
    method: readingCounts.method, source: readingCounts.source,
    count: sql<number>`sum(${readingCounts.count})`.mapWith(Number),
    reads: sumReads(),
    translated: sumReads(sql`${measured} and ${readingCounts.sourceLang} <> ${readingCounts.readLang}`),
  }).from(readingCounts).where(and(lte(readingCounts.day, utcDay(now)), gt(readingCounts.count, 0)))
    .groupBy(readingCounts.method, readingCounts.source);
  const browser = buckets.filter(bucket => bucket.method === "browser");
  return {
    opens: browser.reduce((sum, bucket) => sum + bucket.count, 0),
    reads: browser.reduce((sum, bucket) => sum + bucket.reads, 0),
    translated: browser.reduce((sum, bucket) => sum + bucket.translated, 0),
    sources: READING_SOURCES.map(source => ({
      source, reads: browser.find(bucket => bucket.source === source)?.reads ?? 0,
    })),
    methods: READING_METHODS.filter(method => method !== "browser").map(method => ({
      method, count: buckets.find(bucket => bucket.method === method)?.count ?? 0,
    })),
  };
}

type DailyBucket = typeof readingCounts.$inferSelect;
const sumOpens = (rows: DailyBucket[]) => rows.reduce((sum, row) => sum + row.count, 0);
const sumReads = (rows: DailyBucket[]) => rows.reduce((sum, row) => sum + row.readCount, 0);
function readShare(measured: DailyBucket[]) {
  const readViews = sumOpens(measured);
  const reads = sumReads(measured);
  return { reads, readViews, rate: readViews ? reads / readViews : null };
}

export async function weeklyReadings(db: Db, now: Date) {
  const starts = observationWeeks(now);
  const today = utcDay(now);
  // The zero bucket retains the start of opens and tool requests even on an empty site.
  const [{ since, readStartedOn }] = await db.select({
    since: sql<string | null>`(select min(${readingCounts.day})::text from ${readingCounts})`,
    readStartedOn: entryReadingMetricState.readStartedOn,
  }).from(entryReadingMetricState);
  const rows = await db.select().from(readingCounts).where(and(gte(readingCounts.day, utcDay(starts[0])), lte(readingCounts.day, today)));
  return { since, readStartedOn, weeks: starts.map(start => {
    const week = utcDay(start);
    const end = utcDay(new Date(start.getTime() + 7 * 86400_000));
    const buckets = rows.filter(row => row.day >= week && row.day < end && row.count > 0);
    const browser = buckets.filter(row => row.method === "browser");
    const measured = browser.filter(row => row.day >= readStartedOn);
    const pairs = new Map<string, { sourceLang: string; readLang: string; count: number }>();
    for (const row of buckets) {
      const key = `${row.sourceLang}:${row.readLang}`;
      const pair = pairs.get(key) ?? { sourceLang: row.sourceLang, readLang: row.readLang, count: 0 };
      pair.count += row.count; pairs.set(key, pair);
    }
    return { week, observed: since !== null && since < end, opens: sumOpens(browser),
      readObserved: readStartedOn <= today && readStartedOn < end, ...readShare(measured),
      translated: sumReads(measured.filter(row => row.sourceLang !== row.readLang)),
      sources: READING_SOURCES.map(source => ({ source, ...readShare(measured.filter(row => row.source === source)) })),
      methods: READING_METHODS.filter(method => method !== "browser").map(method => ({ method, count: sumOpens(buckets.filter(row => row.method === method)) })),
      pairs: [...pairs.values()].sort((a, b) => a.sourceLang.localeCompare(b.sourceLang) || a.readLang.localeCompare(b.readLang)),
    };
  }) };
}
