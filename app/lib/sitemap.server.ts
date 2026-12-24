import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries } from "~/lib/db/schema";
import { MAX_PAGE, REPLIES_PER_PAGE } from "~/lib/pagination";
import { principlesIndexVersions } from "~/lib/principles.server";
import { indexablePage, type IndexableVersion } from "~/lib/search-indexing.server";
import { rankedThreadReplies } from "~/lib/thread-page.server";
import { loadTopicIndexVersions, publicIndexTopic, replyTranslationLanguages, topicIndexEditions, type IndexTopic, type ReplyEditions } from "~/lib/topic-indexing.server";
import { loadVillageIndexVersions, VILLAGE_INDEX_BATCH } from "~/lib/village-indexing.server";
import type { SearchIndexing } from "~/lib/search-indexing";

const MAX_URLS = 50_000;
const MAX_BYTES = 50 * 1024 * 1024;
const BATCH = 500;
const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
const URLSET = `${XML}<urlset ${NS} xmlns:xhtml="http://www.w3.org/1999/xhtml">\n`;
const END = "</urlset>\n";

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function xmlUrl(page: SearchIndexing, lastmod?: Date) {
  const modified = lastmod ? `<lastmod>${lastmod.toISOString()}</lastmod>` : "";
  const links = page.alternates.map(({ lang, href }) => `<xhtml:link rel="alternate" hreflang="${escapeXml(lang)}" href="${escapeXml(href)}"/>`).join("");
  return `<url><loc>${escapeXml(page.canonical)}</loc>${modified}${links}</url>\n`;
}

function editions(origin: string, path: string, versions: readonly IndexableVersion[]) {
  const neutral = indexablePage(origin, path, null, versions);
  if (!neutral) return [];
  return [xmlUrl(neutral), ...versions.map(({ lang, lastmod }) => xmlUrl(indexablePage(origin, path, lang, versions)!, lastmod))];
}

type Cursor = number | string | { topic: number; page: number };
type UrlGroup = { id: Cursor; urls: string[] };

// Rank before checking visibility. Deleted and hidden replies occupy slots in
// the reader's unfiltered thread, but never justify a page on their own.
async function publicReplyPages(db: Db, topics: readonly IndexTopic[]) {
  const byId = new Map(topics.map(topic => [topic.id, { topic, replies: new Map<number, ReplyEditions[]>([[1, []]]) }]));
  const ranked = rankedThreadReplies(db, inArray(entries.threadId, [...byId.keys()]));
  const page = sql<number>`1 + (${ranked.position} - 1) / ${REPLIES_PER_PAGE}`.mapWith(Number);
  const rows = await db.selectDistinct({
    id: ranked.threadId, page, lang: ranked.lang, langCode: ranked.langCode,
    // Same-language replies are always original in the topic's own edition.
    translated: sql<string[]>`case when ${ranked.lang} = ${entries.lang} and ${ranked.lang} <> 'other'
      then '{}'::text[] else ${replyTranslationLanguages(db, ranked)} end`,
  }).from(ranked).innerJoin(entries, eq(entries.id, ranked.threadId)).where(and(
    isNull(ranked.hiddenAt), isNull(ranked.deletedAt),
    sql`${ranked.position} <= ${MAX_PAGE * REPLIES_PER_PAGE}`,
  ));
  for (const row of rows) {
    if (row.id === null) continue;
    const { replies } = byId.get(row.id)!;
    const group = replies.get(row.page) ?? [];
    group.push(row);
    replies.set(row.page, group);
  }
  return byId.values();
}

async function* sitemapGroups(db: Db, origin: string, cursor: Cursor): AsyncGenerator<UrlGroup> {
  let after = typeof cursor === "number" ? cursor : typeof cursor === "string" ? 0 : cursor.topic - 1;
  if (cursor === 0) {
    yield { id: 0, urls: [xmlUrl(indexablePage(origin, "/", null)!)] };
    yield { id: 0, urls: editions(origin, "/principles", principlesIndexVersions()) };
  }
  if (cursor === 0 || typeof cursor === "string") {
    let afterSlug = typeof cursor === "string" ? cursor : "";
    for (;;) {
      const batch = await loadVillageIndexVersions(db, { afterSlug });
      for (const { slug, versions } of batch) yield { id: slug, urls: editions(origin, `/v/${slug}`, versions) };
      if (batch.length < VILLAGE_INDEX_BATCH) break;
      afterSlug = batch[batch.length - 1].slug;
    }
  }
  for (;;) {
    const batch = await db.select({
      id: entries.id, lang: entries.lang, langCode: entries.langCode, langSource: entries.langSource, sourceHash: entries.sourceHash,
      hasTitle: sql<boolean>`${entries.title} is not null`, updatedAt: entries.updatedAt, asksStance: entries.asksStance,
    }).from(entries).where(and(gt(entries.id, after), publicIndexTopic())).orderBy(asc(entries.id)).limit(BATCH);
    if (!batch.length) return;
    const [versions, threads] = await Promise.all([
      loadTopicIndexVersions(db, batch), publicReplyPages(db, batch),
    ]);
    for (const { topic, replies } of threads) {
      const pages = [...replies.keys()].sort((a, b) => a - b);
      for (const page of pages) {
        if (typeof cursor === "object" && topic.id === cursor.topic && page <= cursor.page) continue;
        const id = page === pages.at(-1) ? topic.id : { topic: topic.id, page };
        const urls = topicIndexEditions(origin, topic, page, versions.get(topic.id)!, replies.get(page)!)
          .map(({ indexing, lastmod }) => xmlUrl(indexing, lastmod));
        yield { id, urls };
      }
    }
    if (batch.length < BATCH) return;
    after = batch[batch.length - 1].id;
  }
}

// Keep one page's language variants together. A long thread can span files.
export async function* sitemapPages(groups: AsyncIterable<UrlGroup>, after: Cursor, limits = { urls: MAX_URLS, bytes: MAX_BYTES }) {
  const framing = Buffer.byteLength(URLSET + END);
  let bytes = framing;
  let count = 0;
  let lines: string[] = [];
  let last = after;
  for await (const group of groups) {
    if (group.urls.length === 0) continue;
    const size = group.urls.reduce((total, line) => total + Buffer.byteLength(line), 0);
    if (size + framing > limits.bytes || group.urls.length > limits.urls) throw new Error("Sitemap group exceeds its file limits");
    if (count + group.urls.length > limits.urls || bytes + size > limits.bytes) {
      yield { after, body: URLSET + lines.join("") + END };
      after = last;
      bytes = framing;
      count = 0;
      lines = [];
    }
    lines.push(...group.urls);
    bytes += size;
    count += group.urls.length;
    last = group.id;
  }
  if (count > 0) yield { after, body: URLSET + lines.join("") + END };
}

export async function buildSitemap(db: Db, origin: string, after: Cursor | null): Promise<string | null> {
  const start = after ?? 0;
  const pages = sitemapPages(sitemapGroups(db, origin, start), start);
  let single: string | null = null;
  const offsets: Cursor[] = [];
  for await (const page of pages) {
    if (after !== null) return page.body;
    offsets.push(page.after);
    single = offsets.length === 1 ? page.body : null;
  }
  if (offsets.length <= 1) return single;
  const links = offsets.map(offset => {
    const query = typeof offset === "number" ? `after=${offset}`
      : typeof offset === "string" ? `after=0&afterVillage=${encodeURIComponent(offset)}`
      : `after=${offset.topic}&afterPage=${offset.page}`;
    return `<sitemap><loc>${escapeXml(`${origin}/sitemap.xml?${query}`)}</loc></sitemap>\n`;
  });
  const index = `${XML}<sitemapindex ${NS}>\n${links.join("")}</sitemapindex>\n`;
  if (links.length > MAX_URLS || Buffer.byteLength(index) > MAX_BYTES) throw new Error("Sitemap index exceeds its file limits");
  return index;
}
