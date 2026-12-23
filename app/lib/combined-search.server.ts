import { ApiError } from "@google/genai";
import { and, asc, desc, eq, isNotNull, isNull, notExists, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "./db/client.server";
import { entries, profiles, translations } from "./db/schema";
import { retainedAuthorColumn } from "./deleted-member.server";
import { isStale, type ShownKind } from "./display";
import type { Lang, SourceLang } from "./languages";
import { BudgetPausedError, LlmError } from "./llm/index.server";
import { FLAG_STRUCTURE_MISMATCH, HIDDEN_PRIMARY_FLAGS } from "./llm/flags";
import { plainExcerpt } from "./plain-text.server";
import { SEARCH_LIMIT, searchFound, toHits, type SearchFound, type SearchHit, type SearchOptions, type SearchTranslation } from "./search.server";
import { publicTopicPlace } from "./visibility.server";

export type LiteralMatch = {
  field: "title" | "body";
  source: "original" | "translation";
  lang: SourceLang;
  text: string;
  translation: SearchTranslation | null;
};
export type CombinedFound = SearchFound & { match?: LiteralMatch };
export type CombinedHit = SearchHit & { matchKind: "literal" | "semantic"; match?: LiteralMatch };
export type CombinedResults = { found: CombinedFound[]; literalOnly: boolean };

// SQL counterpart of pickTranslation: current human, usable primary, then stale human.
// Pick before testing the text, so a hidden primary or an older alternative cannot reveal a match.
function translationRank() {
  const sameMentions = sql`(${translations.mentionRevision} is null or ${translations.mentionRevision} = ${entries.mentionRevision})`;
  const hidden = sql`array[${sql.join(HIDDEN_PRIMARY_FLAGS.map(flag => sql`${flag}`), sql`, `)}]::text[]`;
  return sql<number | null>`case
    when ${translations.kind} = 'human' then case when 'stale' = any(${translations.flags}) or not ${sameMentions} then 2 else 0 end
    when ${translations.kind} = 'primary' and ${entries.sourceHash} is not null
      and ${translations.sourceHash} = ${entries.sourceHash} and ${sameMentions}
      and not (${translations.flags} && ${hidden}) then 1
    else null end`;
}

// Exclude HTML tags and their attributes. Search saved Markdown, never cached HTML.
// strpos has no wildcard or escape syntax: %, _ and backslash are ordinary characters.
// Keep the non-greedy comment pattern separate: PostgreSQL alternation uses longest-match rules.
const HTML_COMMENT = "<!--[\\s\\S]*?-->";
const HTML_TAG = "</?[A-Za-z][A-Za-z0-9:_-]*(?:\\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\\s*=\\s*(?:[^\\s\"'=<>`]+|'[^']*'|\"[^\"]*\"))?)*\\s*/?>";
const searchableBody = (text: SQLWrapper) => sql<string>`regexp_replace(regexp_replace(${text}, ${HTML_COMMENT}, ' ', 'g'), ${HTML_TAG}, ' ', 'g')`;

type LiteralOptions = Pick<SearchOptions, "readLangs" | "displayLang" | "limit" | "villageId"> & { excludedAuthorIds?: readonly string[] };

function literalMatch(db: Db, query: string, opts: LiteralOptions) {
  const rank = translationRank();
  const picked = (field: "title" | "body") => db.select({
    text: translations.text, kind: translations.kind, engine: translations.engine,
    model: translations.model, fallback: translations.fallback, flags: translations.flags,
  }).from(translations).where(and(
    eq(translations.entryId, entries.id), eq(translations.field, field), eq(translations.lang, opts.displayLang),
    sql`${entries.lang} <> ${opts.displayLang}`,
    opts.readLangs.length ? notInArray(entries.lang, [...opts.readLangs]) : undefined,
    field === "title" ? isNotNull(entries.title) : undefined,
    sql`${rank} is not null`,
  )).orderBy(asc(rank)).limit(1).as(`literal_${field}`);
  const title = picked("title");
  const body = picked("body");
  const holds = (text: SQLWrapper) => sql<boolean>`strpos(lower(${text}), lower(${query})) > 0`;
  const ownTitle = sql`(${entries.kind} = 'topic' and ${holds(entries.title)})`;
  const translatedTitle = sql`(${entries.kind} = 'topic' and ${holds(title.text)})`;
  const ownBody = holds(searchableBody(entries.body));
  const translatedBody = holds(searchableBody(body.text));
  return { title, body, ownTitle, translatedTitle, ownBody, matches: or(ownTitle, translatedTitle, ownBody, translatedBody)! };
}

// Keep PostgreSQL's sub-millisecond precision across pages, including ties broken by ID.
export type LiteralCursor = { rank: number; epoch: string; id: number };
export function parseLiteralCursor(value: string): LiteralCursor | null {
  const parts = /^([01]):(-?\d{1,13}\.\d{6}):([1-9]\d{0,15})$/.exec(value);
  if (!parts || !Number.isSafeInteger(Number(parts[3]))) return null;
  return { rank: Number(parts[1]), epoch: parts[2], id: Number(parts[3]) };
}

export function literalSearchQuery(db: Db, query: string, opts: LiteralOptions, page?: { after: LiteralCursor | null }) {
  const topic = alias(entries, "literal_topic");
  const { title, body, ownTitle, translatedTitle, ownBody, matches } = literalMatch(db, query, opts);
  const rank = sql`case when ${ownTitle} or ${translatedTitle} then 1 else 0 end`;
  const epoch = sql`extract(epoch from ${entries.createdAt})`;
  const after = page?.after;
  return db.select({
    epoch: sql<string>`${epoch}::text`,
    id: entries.id, createdAt: entries.createdAt, kind: entries.kind,
    threadId: sql<number>`coalesce(${entries.threadId}, ${entries.id})`,
    lang: entries.lang, langCode: entries.langCode, title: entries.title, body: entries.body, sourceHash: entries.sourceHash,
    authorHandle: retainedAuthorColumn(entries.authorId),
    topicTitle: topic.title,
    topicBody: sql<string | null>`case when ${topic.title} is null then ${topic.body} end`,
    topicLang: topic.lang, topicSourceHash: topic.sourceHash,
    matchField: sql<"title" | "body">`case when ${ownTitle} or ${translatedTitle} then 'title' else 'body' end`,
    matchOriginal: sql<boolean>`case when ${ownTitle} then true when ${translatedTitle} then false when ${ownBody} then true else false end`,
    matchText: sql<string>`case when ${ownTitle} then ${entries.title} when ${translatedTitle} then ${title.text}
      when ${ownBody} then ${searchableBody(entries.body)} else ${searchableBody(body.text)} end`,
    titleTranslation: { kind: title.kind, engine: title.engine, model: title.model, fallback: title.fallback, flags: title.flags },
    bodyTranslation: { kind: body.kind, engine: body.engine, model: body.model, fallback: body.fallback, flags: body.flags },
  }).from(entries)
    .innerJoin(topic, eq(topic.id, sql`coalesce(${entries.threadId}, ${entries.id})`))
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .leftJoinLateral(title, sql`true`).leftJoinLateral(body, sql`true`)
    .where(and(
      isNull(entries.deletedAt), isNull(entries.hiddenAt), eq(topic.kind, "topic"),
      isNull(topic.deletedAt), isNull(topic.hiddenAt), publicTopicPlace(topic), opts.villageId ? eq(topic.villageId, opts.villageId) : undefined,
      opts.excludedAuthorIds?.length ? notInArray(entries.authorId, [...opts.excludedAuthorIds]) : undefined,
      matches,
      after ? sql`(${rank}, ${epoch}, ${entries.id}) < (${after.rank}, ${after.epoch}::numeric, ${after.id})` : undefined,
    ))
    .orderBy(desc(rank), desc(entries.createdAt), desc(entries.id))
    .limit(page ? SEARCH_LIMIT + 1 : Math.min(opts.limit ?? SEARCH_LIMIT, SEARCH_LIMIT));
}

export async function findLiteral(db: Db, query: string, opts: LiteralOptions): Promise<CombinedFound[]> {
  return literalResults(await literalSearchQuery(db, query, opts), opts);
}

function literalResults(rows: Awaited<ReturnType<typeof literalSearchQuery>>, opts: LiteralOptions): CombinedFound[] {
  return rows.map(({ epoch: _epoch, matchField, matchOriginal, matchText, titleTranslation, bodyTranslation, ...row }) => {
    const tr = matchOriginal ? null : matchField === "title" ? titleTranslation : bodyTranslation;
    return {
      ...row, threadId: Number(row.threadId),
      // A literal hit has no cosine distance; machine output omits this placeholder.
      distance: 0,
      match: {
        field: matchField, source: matchOriginal ? "original" : "translation", lang: matchOriginal ? row.lang as SourceLang : opts.displayLang,
        text: matchText,
        translation: tr?.kind ? { kind: tr.kind as ShownKind, engine: tr.engine, model: tr.model, fallback: tr.fallback ?? false, stale: isStale(tr.flags ?? []), structureMismatch: tr.flags?.includes(FLAG_STRUCTURE_MISMATCH) } : null,
      },
    };
  });
}

// Recognize provider/network failures without swallowing database errors or programming exceptions.
function semanticFailureReason(error: unknown): string | null {
  if (error instanceof BudgetPausedError) return "BudgetPausedError";
  if (error instanceof LlmError) return `LlmError (${error.code})`;
  if (error instanceof ApiError) {
    return Number.isInteger(error.status) && error.status >= 100 && error.status <= 599
      ? `ApiError (${error.status})` : "ApiError";
  }
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) return error.name;
  if (error instanceof TypeError && error.message === "fetch failed") return "TypeError (fetch failed)";
  return null;
}

// Markdown keeps one shared limit. Only the browser has separate pages and a semantic section.
export async function combinedSearch(db: Db, query: string, opts: SearchOptions): Promise<CombinedResults> {
  const limit = Math.min(opts.limit ?? SEARCH_LIMIT, SEARCH_LIMIT);
  const literal = await findLiteral(db, query, { ...opts, limit });
  const semantic = await semanticResults(db, query, { ...opts, limit });
  const ids = new Set(literal.map(row => row.id));
  return { found: [...literal, ...(semantic ?? []).filter(row => !ids.has(row.id))].slice(0, limit), literalOnly: semantic === null };
}

async function semanticResults(db: Db, query: string, opts: Parameters<typeof searchFound>[2]) {
  try {
    return await searchFound(db, query, opts);
  } catch (error) {
    const reason = semanticFailureReason(error);
    if (!reason) throw error;
    // A provider's error message may echo the submitted query.
    console.warn(`[search] semantic search unavailable: ${reason}`);
    return null;
  }
}

export async function screenSearch(db: Db, query: string, opts: SearchOptions, member: boolean, after: LiteralCursor | null) {
  const rows = await literalSearchQuery(db, query, opts, { after });
  const last = rows[SEARCH_LIMIT - 1];
  const next = rows.length > SEARCH_LIMIT ? `${last.matchField === "title" ? 1 : 0}:${last.epoch}:${last.id}` : null;
  const found = literalResults(rows.slice(0, SEARCH_LIMIT), opts);
  if (!member || after) return { found, next, literalOnly: false };

  // Exclude the displayed IDs even if a post changes while the query is being embedded.
  // Only a full page with more matches needs the literal predicate on each neighbor.
  let nonLiteral = found.length ? notInArray(entries.id, found.map(row => row.id)) : undefined;
  if (next) {
    const { title, body, matches } = literalMatch(db, query, opts);
    nonLiteral = and(nonLiteral, notExists(db.select({ one: sql`1` }).from(sql`(select 1) as candidate`)
      .leftJoinLateral(title, sql`true`).leftJoinLateral(body, sql`true`).where(matches)));
  }
  const semantic = await semanticResults(db, query, { llm: opts.llm, villageId: opts.villageId, nonLiteral });
  return { found: [...found, ...(semantic ?? [])], next, literalOnly: semantic === null };
}

// Parse only a bounded window around the match, even when it occurs deep in a long body.
// Titles are plain text. Literal Markdown is displayed as text after removing its formatting.
export async function literalExcerpt(match: LiteralMatch, query: string): Promise<string> {
  const index = match.text.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, index - 80);
  const end = Math.min(match.text.length, Math.max(index, 0) + query.length + 120);
  const window = match.text.slice(start, end);
  const plain = match.field === "title" ? window : await plainExcerpt(window, Math.max(200, [...query].length + 80));
  // Keep literal punctuation when Markdown parsing would consume the matched characters.
  const text = plain.toLowerCase().includes(query.toLowerCase()) ? plain : window.replace(/\s+/g, " ").trim();
  return `${start ? "…" : ""}${text}${end < match.text.length ? "…" : ""}`;
}

export async function combinedHits(db: Db, query: string, result: CombinedResults, opts: SearchOptions): Promise<CombinedHit[]> {
  const hits = await toHits(db, result.found, opts, true);
  return Promise.all(hits.map(async (hit, i): Promise<CombinedHit> => {
    const match = result.found[i].match;
    return { ...hit, matchKind: match ? "literal" : "semantic", ...(match ? { match: { ...match, text: await literalExcerpt(match, query) } } : {}) };
  }));
}
