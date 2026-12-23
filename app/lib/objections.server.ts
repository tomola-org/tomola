import { cursorTime, readingCondition } from "~/lib/reading-page.server";
import { readingPage, type ReadingRequest, type ReadingPage } from "~/lib/reading-page";
import { loadDisplayNames, selectDisplayName } from "./display-names.server";
import { and, desc, eq, exists, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { retainedAuthorColumn } from "./deleted-member.server";
import type { Db } from "~/lib/db/client.server";
import { entries, profiles } from "~/lib/db/schema";
import { wantsTranslation } from "~/lib/display";
import { loadPickedTranslations, loadTitleDisplays, type ListDisplayOptions, type TitleDisplay } from "~/lib/entry-display.server";
import { replyLocationAt } from "~/lib/entries.server";
import type { Lang } from "~/lib/languages";
import { rankedThreadReplies, replyPageAt, replyPagesOf } from "~/lib/thread-page.server";
import { plainExcerpt } from "~/lib/plain-text.server";
import { OBJECTION_PANEL_LIMIT } from "~/lib/stances";
import { publicTopicPlace, undeletedTopic } from "~/lib/visibility.server";

// Question-formulation objection panel: always on question pages, showing alternative questions and objection-marked replies.
// Neither side is declared correct: two lists only, without ranking/labels. Exclude hidden/deleted content even for authors/moderators.
// Only the limited panel applies reaction exclusions and shows one item per writer.
// The complete list and Markdown twins include all visible contributions.

export type AltItem = { id: number; lang: Lang; title: TitleDisplay; authorHandle: string; authorName?: string | null; createdAt: Date };
// excerpt lang is display language for translations, original language otherwise. location gives reply page/anchor.
export type ObjectionItem = { id: number; threadId: number; lang: Lang; excerpt: string; authorHandle: string; authorName?: string | null; createdAt: Date; location: string };
export type ObjectionPanel = { hasItems: boolean; alternatives: AltItem[]; objections: ObjectionItem[] };

// The excerpt is plain text (Markdown removed), this many characters.
const EXCERPT_LENGTH = 160;
const PAGE_SIZE = 50;

// The panel keeps posts without an author profile.
const writerNotExcluded = isNull(profiles.reactionsExcludedAt);
const question = alias(entries, "question");
const questionPlace = (db: Db, questionId: number) => exists(db.select({ id: question.id }).from(question)
  .where(and(eq(question.id, questionId), undeletedTopic(question), eq(question.asksStance, true), publicTopicPlace(question))));

// Alternatives: undeleted, unhidden topics pointing to the original via alt_of.
const altFilter = (db: Db, questionId: number) => and(eq(entries.altOf, questionId), undeletedTopic(), isNull(entries.hiddenAt), publicTopicPlace(), questionPlace(db, questionId));
// Objections: undeleted, unhidden replies marked objection in that question's thread.
const objectionFilter = (db: Db, questionId: number) =>
  and(eq(entries.threadId, questionId), eq(entries.kind, "reply"), eq(entries.stanceTag, "objection"), isNull(entries.deletedAt), isNull(entries.hiddenAt), questionPlace(db, questionId));

const columns = {
  id: entries.id,
  threadId: entries.threadId,
  lang: entries.lang,
  title: entries.title,
  body: entries.body,
  sourceHash: entries.sourceHash,
  authorId: entries.authorId,
  authorHandle: retainedAuthorColumn(entries.authorId),
  createdAt: entries.createdAt,
};

// Latest item per author via DISTINCT ON, newest first up to limit, equally for alternatives and objections.
function latestPerAuthor(db: Db, filter: ReturnType<typeof and>, limit: number) {
  const latest = db
    .selectDistinctOn([entries.authorId], columns)
    .from(entries)
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(filter, writerNotExcluded))
    .orderBy(entries.authorId, desc(entries.createdAt), desc(entries.id))
    .as("latest");
  return db.select().from(latest).orderBy(desc(latest.createdAt), desc(latest.id)).limit(limit);
}

// All items, without per-author grouping, newest first; read limit+1 to detect the next page.
function allNewest(db: Db, filter: ReturnType<typeof and>, limit: number, offset: number, reading?: ReadingRequest) {
  return db
    .select({ ...columns, cursorTime: cursorTime(entries.createdAt) })
    .from(entries)
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(filter, readingCondition([entries.createdAt, entries.id], reading)))
    .orderBy(desc(entries.createdAt), desc(entries.id))
    .limit(limit)
    .offset(offset);
}

type Row = {
  id: number;
  threadId: number | null;
  lang: string;
  title: string | null;
  body: string;
  sourceHash: string | null;
  authorHandle: string | null;
  createdAt: Date;
};

async function toAltItems(db: Db, rows: readonly Row[], opts: ListDisplayOptions): Promise<AltItem[]> {
  const names = await loadDisplayNames(db, rows.map(row => row.authorHandle));
  const titles = await loadTitleDisplays(
    db,
    rows.map((r) => ({ id: r.id, lang: r.lang as Lang, title: r.title, sourceHash: r.sourceHash })),
    opts,
    true,
  );
  return rows.map((r) => ({
    id: r.id,
    lang: r.lang as Lang,
    // A question always has its title (the proposition), and loadTitleDisplays answers for every topic it is given.
    title: titles.get(r.id)!,
    authorHandle: r.authorHandle ?? "?",
    authorName: selectDisplayName(names.get(r.authorHandle ?? "")),
    createdAt: r.createdAt,
  }));
}

async function toObjectionItems(db: Db, rows: readonly Row[], opts: ListDisplayOptions): Promise<ObjectionItem[]> {
  const names = await loadDisplayNames(db, rows.map(row => row.authorHandle));
  const picked = await loadPickedTranslations(
    db,
    opts.originalsOnly ? [] : rows.map((r) => ({ id: r.id, kind: "reply" as const, lang: r.lang as Lang, sourceHash: r.sourceHash })),
    opts.displayLang,
    ["body"],
  );
  const pages = await replyPagesOf(db, rows.map(r => ({ id: r.id, threadId: r.threadId! })));
  return (await Promise.all(rows.map(async (r) => {
    // Display-language translated excerpts when available, following list-title rules: use originals if their language is readable.
    const translated = wantsTranslation(r.lang, opts.readLangs, opts.displayLang) ? (picked.get(r.id)?.body ?? null) : null;
    const threadId = r.threadId as number;
    return {
      id: r.id,
      threadId,
      lang: translated ? opts.displayLang : (r.lang as Lang),
      excerpt: (await plainExcerpt(translated ? translated.text : r.body, EXCERPT_LENGTH)),
      authorHandle: r.authorHandle ?? "?",
      authorName: selectDisplayName(names.get(r.authorHandle ?? "")),
      createdAt: r.createdAt,
      location: replyLocationAt(threadId, r.id, pages.get(r.id) ?? 1),
    };
  })));
}

// Panel: alternatives/objections, latest one per author, newest first up to OBJECTION_PANEL_LIMIT each.
export async function loadObjectionPanel(db: Db, questionId: number, opts: ListDisplayOptions & { limit?: number }): Promise<ObjectionPanel> {
  const limit = opts.limit ?? OBJECTION_PANEL_LIMIT;
  const [alternatives, objections] = await Promise.all([
    latestPerAuthor(db, altFilter(db, questionId), limit),
    latestPerAuthor(db, objectionFilter(db, questionId), limit),
  ]);
  if (!alternatives.length && !objections.length) {
    // Keep the full list reachable even when no item qualifies for a panel slot.
    const [item] = await db.select({ id: entries.id }).from(entries)
      .where(or(altFilter(db, questionId), objectionFilter(db, questionId))).limit(1);
    return { hasItems: !!item, alternatives: [], objections: [] };
  }
  const [altItems, objectionItems] = await Promise.all([toAltItems(db, alternatives, opts), toObjectionItems(db, objections, opts)]);
  return { hasItems: true, alternatives: altItems, objections: objectionItems };
}

// /t/:id/objections: all items without author grouping, newest first, 50/page starting at 1. hasNext if either list has a next page.
export async function listObjections(
  db: Db,
  questionId: number,
  opts: ListDisplayOptions & { page: number; reading?: ReadingRequest; objectionReading?: ReadingRequest },
): Promise<{ alternatives: AltItem[]; objections: ObjectionItem[]; hasNext: boolean; alternativesList?: { topics: AltItem[]; list: ReadingPage }; objectionsList?: { topics: ObjectionItem[]; list: ReadingPage } }> {
  if (!Number.isInteger(opts.page) || opts.page < 1) throw new RangeError("page must be a positive integer");
  const limit = opts.reading?.count ?? PAGE_SIZE, objectionLimit = opts.objectionReading?.count ?? PAGE_SIZE;
  const offset = ((opts.reading?.page ?? opts.page) - 1) * PAGE_SIZE;
  const objectionOffset = ((opts.objectionReading?.page ?? opts.page) - 1) * PAGE_SIZE;
  const [alternatives, objections] = await Promise.all([
    allNewest(db, altFilter(db, questionId), limit + 1, offset, opts.reading),
    allNewest(db, objectionFilter(db, questionId), objectionLimit + 1, objectionOffset, opts.objectionReading),
  ]);
  const [altItems, objectionItems] = await Promise.all([toAltItems(db, alternatives.slice(0, limit), opts), toObjectionItems(db, objections.slice(0, objectionLimit), opts)]);
  const cursor = (row: typeof alternatives[number]) => ({ order: "created", keys: [row.cursorTime, row.id] });
  return { alternatives: altItems, objections: objectionItems, hasNext: alternatives.length > limit || objections.length > objectionLimit,
    ...(opts.reading ? { alternativesList: { topics: altItems, list: readingPage(alternatives.slice(0, limit), opts.reading, cursor, alternatives.length > limit) } } : {}),
    ...(opts.objectionReading ? { objectionsList: { topics: objectionItems, list: readingPage(objections.slice(0, objectionLimit), opts.objectionReading, cursor, objections.length > objectionLimit) } } : {}),
  };
}

// ---- All alternatives/objections for twin frontmatter/end block and manifest, without panel-style per-author filtering ----

export type AlternativeRef = { id: number; title: string; lang: Lang; authorHandle: string };
// Every undeleted, unhidden alternative question, newest first.
export async function listAlternativeRefs(db: Db, questionId: number): Promise<AlternativeRef[]> {
  const rows = await db
    .select({ id: entries.id, title: entries.title, lang: entries.lang, authorHandle: retainedAuthorColumn(entries.authorId) })
    .from(entries)
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(altFilter(db, questionId))
    .orderBy(desc(entries.createdAt), desc(entries.id));
  return rows.map((r) => ({ id: r.id, title: r.title ?? "", lang: r.lang as Lang, authorHandle: r.authorHandle ?? "?" }));
}

export type ObjectionRef = { id: number; authorHandle: string; page: number };
// Every undeleted, unhidden objection, newest first, with its unfiltered thread page.
export async function listObjectionRefs(db: Db, questionId: number): Promise<ObjectionRef[]> {
  const ranked = rankedThreadReplies(db, and(eq(entries.threadId, questionId), questionPlace(db, questionId))!);
  const rows = await db
    .select({ id: ranked.id, position: ranked.position, authorHandle: retainedAuthorColumn(ranked.authorId) })
    .from(ranked)
    .leftJoin(profiles, eq(profiles.userId, ranked.authorId))
    .where(and(eq(ranked.stanceTag, "objection"), isNull(ranked.deletedAt), isNull(ranked.hiddenAt)))
    .orderBy(desc(ranked.createdAt), desc(ranked.id));
  return rows.map((r) => ({ id: r.id, authorHandle: r.authorHandle ?? "?", page: replyPageAt(r.position) }));
}

// Original question shown on an alternative's page, title for linking. Null if missing, non-question, deleted or hidden: show only 「元の問いは読めません」.
// /t/new?alt_of= uses the same eligibility decision for new alternatives.
export async function loadAltOrigin(db: Db, originId: number, opts: ListDisplayOptions): Promise<{ id: number; title: TitleDisplay } | null> {
  const [row] = await db
    .select({ id: entries.id, kind: entries.kind, asksStance: entries.asksStance, lang: entries.lang, title: entries.title, sourceHash: entries.sourceHash, deletedAt: entries.deletedAt, hiddenAt: entries.hiddenAt })
    .from(entries)
    .where(and(eq(entries.id, originId), publicTopicPlace()));
  if (!row || row.kind !== "topic" || !row.asksStance || row.deletedAt || row.hiddenAt) return null;
  const titles = await loadTitleDisplays(db, [{ id: row.id, lang: row.lang as Lang, title: row.title, sourceHash: row.sourceHash }], opts, true);
  return { id: row.id, title: titles.get(row.id)! };
}
