import { and, asc, desc, eq, inArray, notExists, or, sql } from "drizzle-orm";
import { data } from "react-router";
import { z } from "zod";
import type { Db } from "./db/client.server";
import { entries, entryReadingCounts as reads, entryReadingMetricState } from "./db/schema";
import { textSubstringMatch } from "./member-matching.server";
import { TOPICS_PER_PAGE } from "./pagination";
import { parseId, parseIdOrNull } from "./params.server";
import {
  articleHeading, articleTotals, browserRead, publicArticle, recentPositiveReads, utcDay, withArticleTitle,
} from "./reading-counts.server";

type Period = { start: string; end: string };
type Filters = Period & { q: string; order: "most" | "least" | "new" };
type ViewCursor = { id: number; views: number };
type TimeCursor = { id: number; at: string };
type Cursor = ViewCursor | TimeCursor;
const dayMs = 86_400_000;
const pageSize = TOPICS_PER_PAGE;
const invalid = () => data("Invalid filters", { status: 400 });

function date(value: string) {
  if (!z.iso.date().safeParse(value).success || value.startsWith("0000")) throw invalid();
  return value;
}

function filters(params: URLSearchParams, first: string, today: string): Filters {
  const order = params.get("order") || "most";
  if (order !== "most" && order !== "least" && order !== "new") throw invalid();
  const q = (params.get("q") ?? "").trim();
  if (q.includes("\0")) throw invalid();
  const range = params.get("range");
  if (range === "all") return { start: first, end: today, order, q };
  if (range && !["7", "30", "90"].includes(range)) throw invalid();
  const end = !range && params.get("end") ? date(params.get("end")!) : today;
  const start = !range && params.get("start") ? date(params.get("start")!)
    : date(utcDay(new Date(Date.parse(end) - (Number(range || 30) - 1) * dayMs)));
  if (start > end) throw invalid();
  return { start, end, order, q };
}

function cursor(value: string | null): Cursor | undefined {
  if (!value) return;
  if (value.includes("_")) {
    const [at, id, extra] = value.split("_");
    if (extra !== undefined || at.startsWith("0000") || !z.iso.datetime({ precision: 6 }).safeParse(at).success) throw invalid();
    return { at, id: parseId(id) };
  }
  const [count, id, extra] = value.split(".");
  if (extra !== undefined || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count))) throw invalid();
  return { views: Number(count), id: parseId(id) };
}

function matchingArticle(q: string) {
  if (!q) return publicArticle();
  const id = parseIdOrNull(q.replace(/^#/, ""));
  if (/^#\d+$/.test(q)) return and(publicArticle(), id ? eq(entries.id, id) : sql`false`);
  return and(publicArticle(), or(id ? eq(entries.id, id) : undefined, textSubstringMatch(entries.title, q)));
}

// Rank only buckets in the requested window. Zero-view articles come from a
// separate indexed walk so sparse windows need no sort over all public topics.
export function viewedArticlesQuery(db: Db, f: Filters, ascending: boolean, anchor: ViewCursor | undefined, limit: number) {
  const order = ascending ? asc : desc;
  const total = sql<number>`sum(${reads.count})`;
  const direction = ascending ? sql`>` : sql`<`;
  return db.select({ id: reads.entryId }).from(reads)
    .innerJoin(entries, eq(entries.id, reads.entryId))
    .where(and(recentPositiveReads(f.start, f.end), browserRead, matchingArticle(f.q)))
    .groupBy(reads.entryId)
    .having(anchor && sql`(${total}, ${reads.entryId}) ${direction} (${anchor.views}, ${anchor.id})`)
    .orderBy(order(total), order(reads.entryId)).limit(limit);
}

export function newestArticlesQuery(db: Db, f: Filters, backwards: boolean, anchor: TimeCursor | undefined, limit: number) {
  const order = backwards ? asc : desc;
  const direction = backwards ? sql`>` : sql`<`;
  const viewed = db.select({ id: reads.entryId }).from(reads).where(and(eq(reads.entryId, entries.id),
    recentPositiveReads(f.start, f.end), browserRead));
  return db.select({ id: entries.id }).from(entries)
    .where(and(matchingArticle(f.q), f.order === "new" ? undefined : notExists(viewed),
      anchor && sql`(${entries.createdAt}, ${entries.id}) ${direction} (${anchor.at}::timestamptz, ${anchor.id})`))
    .orderBy(order(entries.createdAt), order(entries.id)).limit(limit);
}

async function pageIds(db: Db, f: Filters, backwards: boolean, anchor?: Cursor) {
  const limit = pageSize + 1;
  if (f.order === "new") {
    if (anchor && !("at" in anchor)) throw invalid();
    return newestArticlesQuery(db, f, backwards, anchor, limit);
  }
  const ascending = (f.order === "least") !== backwards;
  const rows: { id: number }[] = [];
  const groups = ascending ? ["zero", "viewed"] : ["viewed", "zero"];
  for (const group of groups) {
    const remaining = limit - rows.length;
    if (group === "zero") {
      if (anchor && !("at" in anchor)) continue;
      rows.push(...await newestArticlesQuery(db, f, backwards, anchor, remaining));
    } else {
      if (anchor && !("views" in anchor)) continue;
      rows.push(...await viewedArticlesQuery(db, f, ascending, anchor, remaining));
    }
    if (rows.length === limit) break;
    anchor = undefined;
  }
  return rows;
}

async function articlePage(db: Db, f: Filters, backwards: boolean, anchor?: Cursor) {
  const keys = await pageIds(db, f, backwards, anchor);
  const ids = keys.slice(0, pageSize).map(row => row.id);
  if (backwards) ids.reverse();
  // Resolve titles and the other methods only for this page, including
  // articles with no rows at all. Recheck visibility when reading the titles.
  // Keep PostgreSQL precision so the next page needs no lookup of a possibly hidden article.
  const at = sql<string>`to_char(${entries.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const page = await db.select({ ...articleHeading, ...articleTotals(), at }).from(entries)
    .leftJoin(reads, and(eq(entries.id, reads.entryId), recentPositiveReads(f.start, f.end)))
    .where(and(inArray(entries.id, ids), publicArticle())).groupBy(entries.id);
  const byId = new Map(page.map(({ at, ...row }) => [row.id, {
    row, key: f.order === "new" || row.browser === 0 ? `${at}_${row.id}` : `${row.browser}.${row.id}`,
  }]));
  const rows = await Promise.all(ids.flatMap(id => {
    const item = byId.get(id);
    return item ? [withArticleTitle(item.row)] : [];
  }));
  const key = (row: typeof rows[number]) => byId.get(row.id)!.key;
  const more = keys.length > pageSize;
  return {
    rows,
    before: rows.length && (backwards ? more : anchor) ? key(rows[0]) : null,
    after: rows.length && (backwards ? anchor : more) ? key(rows.at(-1)!) : null,
  };
}

const zero = { browser: 0, translated: 0, markdown: 0, api: 0, mcp: 0, crawler: 0, readCount: 0, readViews: 0, endCount: 0, endViews: 0 };

export function dailyReadingsQuery(db: Db, id: number, start: string, end: string) {
  return db.select({ day: reads.day, ...articleTotals() }).from(reads)
    .innerJoin(entries, eq(entries.id, reads.entryId))
    .where(and(eq(reads.entryId, id), recentPositiveReads(start, end), publicArticle())).groupBy(reads.day);
}

async function dailyPage(db: Db, id: number, period: Period, until: string | null) {
  const [article] = await db.select(articleHeading).from(entries).where(and(eq(entries.id, id), publicArticle()));
  if (!article) throw data("Not found", { status: 404 });
  const end = until ? date(until) : period.end;
  if (end < period.start || end > period.end) throw invalid();
  const last = Date.parse(end);
  const size = Math.min(pageSize, (last - Date.parse(period.start)) / dayMs + 1);
  const day = (index: number) => utcDay(new Date(last - index * dayMs));
  const totals = await dailyReadingsQuery(db, id, day(size - 1), end);
  const byDay = new Map(totals.map(row => [row.day, row]));
  return {
    ...await withArticleTitle(article),
    rows: Array.from({ length: size }, (_, i) => byDay.get(day(i)) ?? { day: day(i), ...zero }),
    newer: end < period.end ? utcDay(new Date(Math.min(Date.parse(period.end), last + pageSize * dayMs))) : null,
    older: day(size - 1) > period.start ? day(size) : null,
  };
}

export async function articleMetrics(db: Db, params: URLSearchParams, now: Date) {
  const [state] = await db.select().from(entryReadingMetricState);
  const f = filters(params, utcDay(state.startedAt), utcDay(now));
  const before = params.get("before");
  const after = params.get("after");
  if (before && after) throw invalid();
  const anchor = cursor(before || after);
  const article = params.get("article");
  return {
    filters: f, readStartedOn: state.readStartedOn, endStartedOn: state.endStartedOn, before, after,
    page: article ? null : await articlePage(db, f, !!before, anchor),
    daily: article ? await dailyPage(db, parseId(article), f, params.get("until")) : null,
  };
}
