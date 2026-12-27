import { and, eq, inArray, isNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries, profiles, translations } from "~/lib/db/schema";
import { isStale, pickTranslation, SHOWN_KINDS } from "~/lib/display";
import { defaultUiLocale, enabledLangs, previewLangs } from "~/lib/enabled-langs.server";
import type { Thread } from "~/lib/entries.server";
import type { EntryDisplay } from "~/lib/entry-display.server";
import { originalLanguageOf, originalLanguageTag, type Lang, type LangSource } from "~/lib/languages";
import { pageSearch } from "~/lib/pagination";
import { READING_ONLY_PARAM } from "~/lib/reading-lang";
import type { SearchIndexing } from "~/lib/search-indexing";
import type { IndexableVersion } from "~/lib/search-indexing.server";
import { SHARE_LANG_PARAM } from "~/lib/share-language";
import { STANCE_TAGS } from "~/lib/stances";
import { translationRank } from "~/lib/translation-rank.server";
import { listedAsArticle, publicTopicPlace, undeletedTopic } from "~/lib/visibility.server";

export const publicIndexTopic = () => and(undeletedTopic(), listedAsArticle(), isNull(entries.hiddenAt), publicTopicPlace())!;

// Parameters unrelated to the view (including campaign links) disappear
// from the canonical URL. A share or reading hint alone is a separate view.
const viewParams = ["tag", "order", "peek", "review", "write", "reply_to", "nushi_reply", "tr", "old"];
export function isTopicIndexQuery(params: URLSearchParams) {
  if (params.getAll("page").length > 1 || viewParams.some(key => params.has(key))) return false;
  if (!params.has("lang") && (params.has(READING_ONLY_PARAM) || params.has(SHARE_LANG_PARAM))) return false;
  const originals = params.getAll("orig");
  return !originals.length || (originals.length === 1 && originals[0] === "all" && !params.has("lang"));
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

type Source = Pick<IndexTopic, "lang" | "langCode">;
function differentSources(topic: Source, reply: Source) {
  const source = originalLanguageOf(topic);
  if (source !== "other") return source !== originalLanguageOf(reply);
  return !topic.langCode || topic.langCode !== reply.langCode;
}

export type ReplyEditions = Source & { translated: readonly string[] };

type ReplyColumns = { id: SQLWrapper; sourceHash: SQLWrapper; mentionRevision: SQLWrapper };
function usableReplyTranslation(reply: ReplyColumns) {
  return and(eq(translations.entryId, reply.id), eq(translations.field, "body"),
    sql`${translationRank(reply)} is not null`);
}

// A language difference alone does not hide an original. Missing or excluded
// translations leave the source visible. Only the set of usable targets matters.
export function replyTranslationLanguages(db: Db, reply: ReplyColumns) {
  const targets = db.selectDistinct({ lang: translations.lang }).from(translations)
    .where(usableReplyTranslation(reply)).orderBy(translations.lang);
  return sql<string[]>`array${targets}`;
}

type IndexCandidate = IndexTopic & { asksStance: boolean };
type TopicIndexVersions = { versions: readonly IndexableVersion[]; hasPreviewExcerpt: boolean };

// Both panels draw from the whole thread. Check eligible replies before the
// daily selection and per-author limits so the sitemap and every page agree.
async function previewExcerptTopics(db: Db, topics: readonly IndexCandidate[], preview: readonly Lang[]) {
  const targets = preview.flatMap(lang => {
    const ids = topics.filter(topic => topic.asksStance && originalLanguageOf(topic) === lang).map(topic => topic.id);
    return ids.length ? [and(inArray(entries.threadId, ids), eq(translations.lang, lang))] : [];
  });
  if (!targets.length) return new Set<number>();
  const rows = await db.selectDistinct({ id: entries.threadId }).from(entries)
    .innerJoin(translations, usableReplyTranslation(entries))
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(or(...targets), ne(entries.lang, translations.lang), eq(entries.kind, "reply"),
      inArray(entries.stanceTag, STANCE_TAGS), isNull(entries.hiddenAt), isNull(entries.deletedAt),
      isNull(profiles.reactionsExcludedAt)));
  return new Set(rows.map(row => row.id));
}

type TopicEdition = { query: string; tag: string; lastmod?: Date };

// Generate the sitemap and HTML links from the same set of public editions.
// Keep the URL selector separate from the language of the actual text.
export function topicIndexEditions(origin: string, topic: Pick<IndexTopic, "id" | "lang" | "langCode" | "langSource" | "updatedAt">,
  page: number, { versions, hasPreviewExcerpt }: TopicIndexVersions, replies: readonly ReplyEditions[]) {
  const base = `${origin}/t/${topic.id}${pageSearch("", page)}`;
  const url = (query: string) => query ? `${base}${page === 1 ? "?" : "&"}${query}` : base;
  const source = originalLanguageOf(topic);
  const foreign = replies.filter(reply => differentSources(topic, reply));
  const translated = (reply: ReplyEditions, lang: string) =>
    originalLanguageOf(reply) !== lang && reply.translated.includes(lang);
  // An ordinary preview-language edition must never publish a translated reply.
  const hideSource = hasPreviewExcerpt || (previewLangs().some(lang => lang === source) && foreign.some(reply => translated(reply, source)));
  const ordinary = versions.filter(v => !hideSource || v.lang !== source);
  const hasSource = ordinary.some(v => v.lang === source);
  // With no preferences the server selects the enabled source, even if
  // its preview translation of a reply prevents indexing this page.
  const fallback = versions.some(v => v.lang === source) ? source : defaultUiLocale();
  const neutral = ordinary.some(v => v.lang === fallback);
  // A saved default selects the same URLs and screen language as any other
  // source. Only the language alternate requires a confirmed language.
  const sourceTag = topic.langSource === "default" ? "" : originalLanguageTag(topic);
  const editions: TopicEdition[] = ordinary.map(({ lang, lastmod }) => ({
    query: `lang=${lang}`, tag: lang === source ? sourceTag : lang, lastmod,
  }));
  const missingReply = foreign.some(reply => ordinary.every(v => translated(reply, v.lang)));
  if (!hasSource || missingReply) {
    const tag = foreign.length ? "" : sourceTag;
    editions.push({ query: "orig=all", tag: ordinary.some(v => v.lang === tag) ? "" : tag,
      lastmod: foreign.length ? undefined : topic.updatedAt });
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

export async function shownTopicIndexing(db: Db, origin: string, thread: Thread, params: URLSearchParams,
  index: TopicIndexVersions, displayOf: (id: number) => EntryDisplay): Promise<SearchIndexing | null> {
  const { topic, replies, page } = thread;
  const { versions } = index;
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
  const foreign = visible.filter(reply => differentSources(topic, reply));
  // An unavailable topic source already requires orig=all. In that case
  // only the languages matter when deciding whether to add an alternate.
  const sources = foreign.length && versions.some(v => v.lang === originalLanguageOf(topic))
    ? await db.selectDistinct({
      lang: entries.lang, langCode: entries.langCode, translated: replyTranslationLanguages(db, entries),
    }).from(entries).where(inArray(entries.id, foreign.map(reply => reply.id)))
    : foreign.map(({ lang, langCode }) => ({ lang, langCode, translated: [] }));
  return topicIndexEditions(origin, topic, page, index, sources).find(e => e.query === query)?.indexing ?? null;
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

export async function loadTopicIndexVersions(db: Db, topics: readonly IndexCandidate[]): Promise<Map<number, TopicIndexVersions>> {
  const enabled = enabledLangs();
  const preview = previewLangs();
  const targets = enabled.filter(lang => !preview.includes(lang));
  const translationsQuery = topics.length && targets.length ? db.select({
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
  const [rows, excerpts] = await Promise.all([translationsQuery, previewExcerptTopics(db, topics, preview)]);
  const grouped = new Map<number, IndexTranslation[]>();
  for (const row of rows) {
    const group = grouped.get(row.entryId) ?? [];
    group.push(row);
    grouped.set(row.entryId, group);
  }
  return new Map(topics.map(topic => [topic.id, {
    versions: topicIndexVersions(topic, grouped.get(topic.id) ?? [], enabled, preview),
    hasPreviewExcerpt: excerpts.has(topic.id),
  }]));
}
