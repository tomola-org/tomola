import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries, translations } from "~/lib/db/schema";
import { isStale, pickTranslation, SHOWN_KINDS } from "~/lib/display";
import { defaultUiLocale, enabledLangs, previewLangs } from "~/lib/enabled-langs.server";
import type { Thread } from "~/lib/entries.server";
import type { EntryDisplay } from "~/lib/entry-display.server";
import { originalLanguageOf, originalLanguageTag, type Lang, type LangSource } from "~/lib/languages";
import { NOTICE_PARAMS } from "~/lib/notice-params";
import { pageSearch } from "~/lib/pagination";
import { READING_ONLY_PARAM } from "~/lib/reading-lang";
import type { SearchIndexing } from "~/lib/search-indexing";
import type { IndexableVersion } from "~/lib/search-indexing.server";
import { SHARE_LANG_PARAM } from "~/lib/share-language";
import { publicTopicPlace, undeletedTopic } from "~/lib/visibility.server";

export const publicIndexTopic = () => and(undeletedTopic(), isNull(entries.hiddenAt), publicTopicPlace())!;

// A reading-language hint or a one-time notice may accompany an explicit
// edition. Filtered lists and per-entry switches have no canonical edition.
export function isTopicIndexQuery(params: URLSearchParams) {
  if (params.getAll("page").length > 1) return false;
  if (params.has("orig")) {
    return params.get("orig") === "all" && params.getAll("orig").length === 1
      && [...params.keys()].every(key => key === "orig" || key === "page");
  }
  const allowed = new Set(["page", "lang", ...NOTICE_PARAMS]);
  if (params.has("lang")) {
    allowed.add(READING_ONLY_PARAM);
    allowed.add(SHARE_LANG_PARAM);
  }
  return [...params.keys()].every(key => allowed.has(key));
}

export type IndexTopic = {
  id: number;
  lang: string;
  langCode?: string | null;
  langSource?: LangSource | null;
  sourceHash: string | null;
  hasTitle: boolean;
  updatedAt?: Date;
};

type Source = Pick<IndexTopic, "lang" | "langCode" | "langSource">;
export function differentSources(topic: Source, reply: Source) {
  if (topic.langSource === "default" || reply.langSource === "default") return true;
  const source = originalLanguageOf(topic);
  if (source !== "other") return source !== originalLanguageOf(reply);
  return !topic.langCode || topic.langCode !== reply.langCode;
}

type TopicEdition = { query: string; tag: string; lastmod?: Date };

// Generate the sitemap and HTML links from the same set of public editions.
// Keep the URL selector separate from the language of the actual text.
export function topicIndexEditions(origin: string, topic: Source & { id: number; updatedAt?: Date },
  page: number, versions: readonly IndexableVersion[], mixed: boolean) {
  const base = `${origin}/t/${topic.id}${pageSearch("", page)}`;
  const url = (query: string) => query ? `${base}${page === 1 ? "?" : "&"}${query}` : base;
  const source = originalLanguageOf(topic);
  const hasSource = versions.some(v => v.lang === source);
  // A fallback chosen when detection failed still governs the screen.
  // It cannot identify the original for a language-specific search result.
  const uncertain = topic.langSource === "default";
  // In a preview language, the ordinary source edition can also translate
  // foreign replies. Only the originals view guarantees their source text.
  const originalsOnly = uncertain || (mixed && previewLangs().some(lang => lang === source));
  const editions: TopicEdition[] = versions
    .filter(v => !originalsOnly || v.lang !== source)
    .map(({ lang, lastmod }) => ({ query: `lang=${lang}`, tag: lang, lastmod }));
  // Without language preferences a neutral request gets the enabled source
  // or the site default. Never advertise an excluded fallback.
  const fallback = hasSource ? source : defaultUiLocale();
  const neutral = editions.some(e => e.tag === fallback);
  if (!hasSource || uncertain || mixed) {
    const tag = mixed ? "" : originalLanguageTag(topic);
    editions.push({ query: "orig=all", tag: versions.some(v => v.lang === tag) ? "" : tag,
      lastmod: mixed ? undefined : topic.updatedAt });
  }
  if (neutral) {
    editions.push({ query: "", tag: "x-default", lastmod: topic.updatedAt });
  }
  const alternates = editions.filter(e => e.tag).map(e => ({ lang: e.tag, href: url(e.query) }));
  return editions.map(({ query, tag, lastmod }) => ({
    query, lastmod: page === 1 ? lastmod : undefined,
    indexing: { canonical: url(query), alternates: tag ? alternates : [] },
  }));
}

export function shownTopicIndexing(origin: string, thread: Thread, params: URLSearchParams,
  versions: readonly IndexableVersion[], displayOf: (id: number) => EntryDisplay): SearchIndexing | null {
  const { topic, replies, page } = thread;
  const visible = replies.filter(r => r.visibility === "visible");
  const article = displayOf(topic.id);
  const lang = params.get("lang");
  const originals = params.get("orig") === "all";
  if (originals) {
    if (article.shown !== "original" || visible.some(r => displayOf(r.id).shown !== "original")) return null;
  } else {
    if (article.shown !== "original" && (article.shown !== "translation" || article.translation?.stale !== false)) return null;
    const shown = article.shown === "original" ? originalLanguageOf(topic) : article.translation?.lang;
    if ((lang !== null && lang !== shown) || !versions.some(v => v.lang === shown)) return null;
    // A negotiated preview translation of a reply can accompany an untranslated article.
    const preview = previewLangs();
    if (visible.some(r => {
      const view = displayOf(r.id);
      return view.shown === "translation" && view.translation && preview.includes(view.translation.lang);
    })) return null;
  }
  const query = originals ? "orig=all" : lang === null ? "" : `lang=${lang}`;
  const mixed = visible.some(r => differentSources(topic, r));
  return topicIndexEditions(origin, topic, page, versions, mixed).find(e => e.query === query)?.indexing ?? null;
}

export type IndexTranslation = {
  entryId: number;
  lang: string;
  field: string;
  kind: string;
  sourceHash: string | null;
  flags: string[];
  mentionRevision: number | null;
  currentMentionRevision: number;
  hasText: boolean;
  updatedAt: Date;
};

export function topicIndexVersions(topic: IndexTopic, rows: readonly IndexTranslation[], enabled: readonly Lang[], preview: readonly Lang[]): IndexableVersion[] {
  const original = originalLanguageOf(topic);
  return enabled.flatMap(lang => {
    if (lang === original) return [{ lang, lastmod: topic.updatedAt }];
    if (preview.includes(lang) || topic.sourceHash === null) return [];
    const here = rows.filter(row => row.lang === lang);
    // Use the same preference and display exclusions as Markdown and HTML.
    // Indexing also needs a complete translation of the current revision.
    const current = (field: string) => {
      const selected = pickTranslation(here.filter(row => row.field === field), topic.sourceHash, here[0]?.currentMentionRevision);
      return selected && selected.sourceHash === topic.sourceHash && selected.hasText && !isStale(selected.flags)
        && (selected.mentionRevision === null || selected.mentionRevision === selected.currentMentionRevision) ? selected : null;
    };
    const body = current("body");
    const title = topic.hasTitle ? current("title") : null;
    if (!body || (topic.hasTitle && !title)) return [];
    return [{ lang, lastmod: title && title.updatedAt > body.updatedAt ? title.updatedAt : body.updatedAt }];
  });
}

export async function loadTopicIndexVersions(db: Db, topics: readonly IndexTopic[]): Promise<Map<number, IndexableVersion[]>> {
  const enabled = enabledLangs();
  const preview = previewLangs();
  const targets = enabled.filter(lang => !preview.includes(lang));
  const rows = topics.length && targets.length ? await db.select({
    entryId: translations.entryId,
    lang: translations.lang,
    field: translations.field,
    kind: translations.kind,
    sourceHash: translations.sourceHash,
    flags: translations.flags,
    mentionRevision: translations.mentionRevision,
    currentMentionRevision: entries.mentionRevision,
    hasText: sql<boolean>`length(btrim(${translations.text})) > 0`,
    updatedAt: translations.updatedAt,
  }).from(translations).innerJoin(entries, eq(entries.id, translations.entryId)).where(and(
    inArray(translations.entryId, topics.map(topic => topic.id)),
    inArray(translations.lang, targets),
    inArray(translations.kind, SHOWN_KINDS),
  )) : [];
  const grouped = new Map<number, IndexTranslation[]>();
  for (const row of rows) {
    const group = grouped.get(row.entryId) ?? [];
    group.push(row);
    grouped.set(row.entryId, group);
  }
  return new Map(topics.map(topic => [topic.id, topicIndexVersions(topic, grouped.get(topic.id) ?? [], enabled, preview)]));
}
