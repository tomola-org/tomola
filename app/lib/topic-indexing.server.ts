import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries, translations } from "~/lib/db/schema";
import { isStale, pickTranslation, SHOWN_KINDS } from "~/lib/display";
import { enabledLangs, previewLangs } from "~/lib/enabled-langs.server";
import { originalLanguageOf, type Lang } from "~/lib/languages";
import { NOTICE_PARAMS } from "~/lib/notice-params";
import { pageSearch } from "~/lib/pagination";
import { READING_ONLY_PARAM } from "~/lib/reading-lang";
import type { IndexableVersion } from "~/lib/search-indexing.server";
import { SHARE_LANG_PARAM } from "~/lib/share-language";
import { publicTopicPlace, undeletedTopic } from "~/lib/visibility.server";

export const publicIndexTopic = () => and(undeletedTopic(), isNull(entries.hiddenAt), publicTopicPlace())!;

export function topicIndexPath(id: number, page: number) {
  return `/t/${id}${pageSearch("", page)}`;
}

// A reading-language hint or a one-time notice may accompany an explicit
// edition. Filtered lists and per-entry switches have no canonical edition.
export function isTopicIndexQuery(params: URLSearchParams) {
  const allowed = new Set(["page", "lang", ...NOTICE_PARAMS]);
  if (params.has("lang")) {
    allowed.add(READING_ONLY_PARAM);
    allowed.add(SHARE_LANG_PARAM);
  }
  return params.getAll("page").length <= 1 && [...params.keys()].every(key => allowed.has(key));
}

export type IndexTopic = {
  id: number;
  lang: string;
  langCode?: string | null;
  sourceHash: string | null;
  hasTitle: boolean;
  updatedAt?: Date;
};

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
