import { and, asc, gt, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries } from "~/lib/db/schema";
import { principlesIndexVersions } from "~/lib/principles.server";
import { indexablePage, type IndexableVersion } from "~/lib/search-indexing.server";
import { loadTopicIndexVersions, publicIndexTopic } from "~/lib/topic-indexing.server";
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

function editions(origin: string, path: string, versions: readonly IndexableVersion[], neutralModified?: Date) {
  const neutral = indexablePage(origin, path, null, versions);
  if (!neutral) return [];
  return [xmlUrl(neutral, neutralModified), ...versions.map(({ lang, lastmod }) => xmlUrl(indexablePage(origin, path, lang, versions)!, lastmod))];
}

type Cursor = number | string;
type UrlGroup = { id: Cursor; urls: string[] };

async function* sitemapGroups(db: Db, origin: string, cursor: Cursor): AsyncGenerator<UrlGroup> {
  let after = typeof cursor === "number" ? cursor : 0;
  if (cursor === 0) {
    yield { id: 0, urls: [xmlUrl(indexablePage(origin, "/", null)!)] };
    yield { id: 0, urls: editions(origin, "/principles", principlesIndexVersions()) };
  }
  if (after === 0) {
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
      id: entries.id, lang: entries.lang, langCode: entries.langCode, sourceHash: entries.sourceHash,
      hasTitle: sql<boolean>`${entries.title} is not null`, updatedAt: entries.updatedAt,
    }).from(entries).where(and(gt(entries.id, after), publicIndexTopic())).orderBy(asc(entries.id)).limit(BATCH);
    const versions = await loadTopicIndexVersions(db, batch);
    for (const topic of batch) {
      const urls = editions(origin, `/t/${topic.id}`, versions.get(topic.id) ?? [], topic.updatedAt);
      if (urls.length) yield { id: topic.id, urls };
    }
    if (batch.length < BATCH) return;
    after = batch[batch.length - 1].id;
  }
}

// Keep language variants together. A child starts after the last village or
// topic in the preceding file, so it can seek directly to its batch.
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
    const query = typeof offset === "number" ? `after=${offset}` : `after=0&afterVillage=${encodeURIComponent(offset)}`;
    return `<sitemap><loc>${escapeXml(`${origin}/sitemap.xml?${query}`)}</loc></sitemap>\n`;
  });
  const index = `${XML}<sitemapindex ${NS}>\n${links.join("")}</sitemapindex>\n`;
  if (links.length > MAX_URLS || Buffer.byteLength(index) > MAX_BYTES) throw new Error("Sitemap index exceeds its file limits");
  return index;
}
