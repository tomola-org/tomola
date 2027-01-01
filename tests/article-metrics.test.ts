import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { entries, entryReadingCounts, entryReadingMetricState, villages } from "~/lib/db/schema";
import { newestArticlesQuery } from "~/lib/article-metrics.server";
import { PG_MODE } from "./helpers/pg-test";
import { TOPICS_PER_PAGE } from "~/lib/pagination";
import { articleCounts } from "~/components/reading-metrics";
import ArticleMetrics, { loader } from "~/routes/admin-metrics-articles";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";

const path = "/admin/metrics/articles";
let h: RouteHarness;
const load = (query = "", as = "opviews") => loader(h.args(h.request(path + query, { as })));
const show = async (query: string) => {
  const loaderData = await load(query);
  return renderInRouter(() => routeElement(ArticleMetrics, { loaderData }), path + query);
};
const seed = () => ({ kind: "topic" as const, authorId: h.ids.viewer, lang: "ja", title: "Article", body: "Body fixture" });

beforeEach(async () => {
  h = await setupRouteHarness();
  vi.stubEnv("OPERATOR_EMAILS", "opviews@example.com,mailviews@example.com");
  await h.signIn("opviews", { passkey: true });
  await h.signIn("viewer");
  await h.db.update(entryReadingMetricState).set({ startedAt: new Date("2025-12-01T12:00:00Z"), endStartedOn: "2026-09-29", readStartedOn: "2026-09-29" });
});
afterEach(() => { h.restore(); vi.unstubAllEnvs(); });

it("gates both list and detail before reading filters and requires current operator evidence", async () => {
  await h.signIn("mailviews");
  for (const query of ["", "?article=1"]) {
    expect(await h.outcome(() => load(query, "viewer"))).toMatchObject({ status: 404 });
    const unverified = await h.outcome(() => load(query, "mailviews"));
    expect(unverified.status).toBe(302);
    const redirect = new URL(unverified.location!, "http://localhost");
    expect(redirect.searchParams.get("reauth")).toBe("operator");
    expect(redirect.searchParams.get("next")).toBe(path + query);
  }
  expect((await load()).page?.rows).toEqual([]);
});

it("only lists public topics, supports literal title and number searches and omits reader and post details", async () => {
  const [closed] = await h.db.insert(villages).values({ kind: "closed" }).returning();
  const [visible, hidden, deleted, privatePost, zero] = await h.db.insert(entries).values([
    { ...seed(), title: "A 10% Increase" }, { ...seed(), hiddenAt: new Date() }, { ...seed(), deletedAt: new Date() },
    { ...seed(), villageId: closed.id }, { ...seed(), title: null, body: "A brief post" },
  ]).returning();
  const [reply] = await h.db.insert(entries).values({ ...seed(), kind: "reply", title: null, threadId: visible.id }).returning();
  await h.db.insert(entryReadingCounts).values([hidden, deleted, privatePost, visible].map(row => ({
    entryId: row.id, day: "2026-09-29", method: "browser" as const, count: 5, isTranslated: false,
  })));
  const result = await load();
  expect(result.page?.rows).toEqual([
    { id: visible.id, title: visible.title, browser: 5, translated: 0, endViews: 5, endCount: 0, readViews: 5, readCount: 0, markdown: 0, api: 0, mcp: 0, crawler: 0 },
    { id: zero.id, title: "A brief post", browser: 0, translated: 0, endViews: 0, endCount: 0, readViews: 0, readCount: 0, markdown: 0, api: 0, mcp: 0, crawler: 0 },
  ]);
  expect(JSON.stringify(result)).not.toContain(h.ids.viewer);
  for (const q of ["%25", "INCREASE", String(visible.id), "%23" + visible.id]) {
    expect((await load("?q=" + q)).page?.rows.map(row => row.id)).toEqual([visible.id]);
  }
  for (const row of [hidden, deleted, privatePost, reply]) {
    expect((await load("?q=" + row.id)).page?.rows).toEqual([]);
    expect(await h.outcome(() => load("?article=" + row.id))).toMatchObject({ status: 404 });
  }
  const html = await show("?range=7&q=increase&order=least");
  expect(html).toMatch(/<form[^>]*method="get"/i);
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map(match => new URL(match[1].replaceAll("&amp;", "&"), "http://localhost" + path));
  const detail = hrefs.find(url => url.searchParams.has("article"))!;
  expect(Object.fromEntries(detail.searchParams)).toEqual({
    q: "increase", order: "least", start: "2026-09-24", end: "2026-09-30", article: String(visible.id),
  });
  expect((await load(detail.search)).daily?.rows).toHaveLength(7);
});

it("finds digits in titles as well as article numbers unless prefixed with a hash", async () => {
  const [numbered] = await h.db.insert(entries).values(seed()).returning();
  const [titled] = await h.db.insert(entries).values({ ...seed(), title: `Report #${numbered.id} for 2026` }).returning();
  await h.db.insert(entryReadingCounts).values({
    entryId: titled.id, day: "2026-09-29", method: "browser", count: 1, isTranslated: false,
  });
  const find = async (q: string) => (await load("?q=" + encodeURIComponent(q))).page!.rows.map(row => row.id);
  expect(await find("2026")).toEqual([titled.id]);
  expect(await find(String(numbered.id))).toEqual([titled.id, numbered.id]);
  expect(await find("#" + numbered.id)).toEqual([numbered.id]);
});

it("rejects NULs and default windows that cross year one, while accepting an explicit first day", async () => {
  for (const query of ["?q=20%0026", "?range=all&q=%00", "?end=0001-01-01", "?end=0001-01-29"]) {
    expect(await h.outcome(() => load(query))).toMatchObject({ status: 400 });
  }
  expect((await load("?start=0001-01-01&end=0001-01-01")).filters.start).toBe("0001-01-01");
  expect((await load("?end=0001-01-30")).filters.start).toBe("0001-01-01");
});

it("uses inclusive UTC windows, fills days without reads and divides only by measured browser views", async () => {
  const [topic] = await h.db.insert(entries).values(seed()).returning();
  const id = topic.id;
  const row = { entryId: id, day: "2026-09-29", isTranslated: false, count: 1 };
  await h.db.insert(entryReadingCounts).values([
    { ...row, day: "2025-12-01", method: "browser", count: 100 },
    { ...row, day: "2026-09-05", method: "browser", count: 25 },
    { ...row, day: "2026-09-28", method: "browser", count: 12 },
    { ...row, method: "browser", count: 3, readCount: 1, endCount: 1 },
    { ...row, method: "browser", isTranslated: true, endCount: 1 },
    { ...row, method: "api", count: 2 }, { ...row, method: "markdown", count: 3 },
    { ...row, method: "mcp", count: 4 }, { ...row, method: "ai_crawler", count: 5 },
  ]);
  for (const [range, total] of [["7", 16], ["30", 41], ["90", 41], ["all", 141]]) {
    expect((await load("?range=" + range)).page?.rows[0].browser).toBe(total);
  }
  const query = "?start=2026-09-28&end=2026-09-30";
  const first = (await load(query)).page!.rows[0];
  expect(first).toMatchObject({ browser: 16, readViews: 4, readCount: 1, endViews: 4, endCount: 2 });
  expect(articleCounts(first, true)).toContain("1 (25.0%)");
  expect(articleCounts(first, true).some(value => value.includes("50.0%"))).toBe(true);
  const daily = (await load(query + "&article=" + id)).daily!;
  expect(daily.rows).toHaveLength(3);
  expect(daily.rows[0]).toMatchObject({ day: "2026-09-30", browser: 0, endViews: 0, endCount: 0 });
  expect(daily.rows[1]).toEqual({ day: "2026-09-29", browser: 4, translated: 1, readCount: 1, readViews: 4, endCount: 2, endViews: 4, api: 2, markdown: 3, mcp: 4, crawler: 5 });
  expect(daily.rows[2]).toMatchObject({ day: "2026-09-28", browser: 12, endViews: 0 });
  expect(articleCounts(daily.rows[2], false).join("")).not.toContain("%");
  const long = "?range=all&article=" + id;
  const { older, rows } = (await load(long)).daily!;
  const previous = (await load(long + "&until=" + older)).daily!;
  expect(Date.parse(rows.at(-1)!.day) - Date.parse(previous.rows[0].day)).toBe(86400_000);
  expect((await load(long + "&until=" + previous.newer)).daily?.rows).toEqual(rows);
  for (const bad of ["?start=2026-02-30", "?start=2026-09-30&end=2026-09-29", "?order=bad", "?after=x"]) {
    expect(await h.outcome(() => load(bad))).toMatchObject({ status: 400 });
  }
});

it.each(["most", "least", "new"])("pages both ways through ties and zero-view articles in %s order", async order => {
  const n = TOPICS_PER_PAGE * 2 + 7;
  const articles = await h.db.insert(entries).values(Array.from({ length: n }, (_, i) => ({
    ...seed(), title: "List " + i, createdAt: new Date(Date.UTC(2026, 7, 31 - Math.floor(i / 3))),
  }))).returning();
  const views = new Map(articles.map((row, i) => [row.id, i % 2 ? (i % 5 + 1) : 0]));
  await h.db.insert(entryReadingCounts).values(articles.map(({ id }) => ({
    entryId: id, day: "2026-09-29", isTranslated: false, method: "browser" as const, count: views.get(id)!,
  })));
  const list = async (cursor = "") => (await load("?q=list&order=" + order + cursor)).page!;
  const rows = [];
  let page = await list();
  expect(page.before).toBeNull();
  for (;;) {
    rows.push(...page.rows);
    if (!page.after) break;
    expect(rows.length).toBeLessThan(n);
    const next = await list("&after=" + page.after);
    expect((await list("&before=" + next.before)).rows).toEqual(page.rows);
    page = next;
  }
  expect(rows.map(row => row.id).sort()).toEqual(articles.map(row => row.id).sort());
  if (order === "new") {
    expect(rows.map(row => row.id)).toEqual(articles.sort((a, b) => +b.createdAt - +a.createdAt || b.id - a.id).map(row => row.id));
  } else {
    expect(rows.map(row => row.browser)).toEqual([...views.values()].sort((a, b) => order === "most" ? b - a : a - b));
  }
});

it.each(["most", "least", "new"])("continues in both directions when a boundary article becomes hidden in %s order", async order => {
  const articles = await h.db.insert(entries).values(Array.from({ length: TOPICS_PER_PAGE + 2 }, (_, i) => ({
    ...seed(), createdAt: sql`timestamptz '2026-09-01 00:00:00Z' + ${i} * interval '1 microsecond'`,
  }))).returning({ id: entries.id });
  const list = async (cursor = "") => (await load("?order=" + order + cursor)).page!;
  const first = await list();
  const boundary = first.rows.at(-1)!;
  await h.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, boundary.id));
  const next = await list("&after=" + first.after);
  expect(next.rows.map(row => row.id)).toEqual([articles[1].id, articles[0].id]);
  await h.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, next.rows[0].id));
  expect((await list("&before=" + next.before)).rows).toEqual(first.rows.slice(0, -1));
});

it.skipIf(!PG_MODE)("seeks into the topic index for recent and unread pages", { tags: ["postgres"] }, async () => {
  await h.db.execute(sql`insert into ${entries} (kind, author_id, lang, title, body, created_at)
    select 'topic', ${h.ids.viewer}, 'ja', 'Topic', 'Body', now() - age * interval '1 minute'
    from generate_series(1, 3000) as age`);
  await h.db.execute(sql`analyze ${entries}`);
  const [anchor] = await h.db.select({ id: entries.id, createdAt: entries.createdAt }).from(entries).orderBy(entries.id).offset(1500).limit(1);
  for (const order of ["new", "least"] as const) {
    const query = newestArticlesQuery(h.db, { start: "2026-09-01", end: "2026-09-30", q: "", order },
      false, { id: anchor.id, at: anchor.createdAt.toISOString() }, TOPICS_PER_PAGE + 1);
    const result = await h.db.execute(sql`explain (analyze, buffers) ${query.getSQL()}`) as { rows: { "QUERY PLAN": string }[] };
    const plan = result.rows.map(row => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("entries_topic_created_idx");
    expect(plan).not.toMatch(/Seq Scan on entries\b/);
  }
});
