import { villagesEnabled } from "./villages-enabled.server";
import { nushiAllowedInVillage } from "./nushi-config.server";
import { materialVillage, readVillageAiMaterial } from "./village-ai-materials.server";
import { villageSlug } from "./villages.server";
import { closeResults, findSimilar } from "./search.server";
import { resolveEmbeddingEngine } from "./llm/config.server";
import { isUsableEmbedding } from "./llm/index.server";
import { meteredEngine } from "./llm/metering.server";
import type { LlmEnv } from "./llm/types";
import { readPostAiMaterial } from "./post-ai-materials.server";
import { aiVisibleMarkdown, visibleUnicode } from "./ai-visible-text.server";
import { and, asc, eq, or, sql, isNull, inArray, desc } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { entries, profiles, villages } from "./db/schema";
import { rootTopic, rootTopicOn, visibleWithTopic } from "./visibility.server";
import { retainedAuthorColumn } from "./deleted-member.server";
import { authorLabel } from "./deleted-member";
import { loadMdTranslations } from "./md/translations.server";
import { loadReplyLocations } from "./reply-locations.server";
import { AI_QUESTION_LIMITS, clipQuestionText, type AiQuestionScope } from "./ai-questions";
import type { Lang, SourceLang } from "./languages";

export type AiQuestionSource = {
  id: string;
  kind: "post" | "reply" | "material";
  field: "title" | "body";
  author: string;
  lang: string;
  original: string;
  href: string;
  sourceHash: string | null;
  quoteLanguage?: Lang;
  placement?: string | null;
  authorId?: string;
  translation?: { text: string; lang: Lang; stale: boolean };
};
export type AiQuestionMaterials = { sources: AiQuestionSource[]; scope: AiQuestionScope; targetPlacement?: string | null };

export async function projectQuestionSource<T extends Pick<AiQuestionSource, "kind" | "field" | "author" | "original" | "translation">>(raw: T): Promise<T> {
  const project = async (text: string) => raw.field === "title" ? visibleUnicode(text) : (await aiVisibleMarkdown(text, raw.kind !== "material")).text;
  return { ...raw, author: visibleUnicode(raw.author), original: await project(raw.original), ...(raw.translation ? { translation: { ...raw.translation, text: await project(raw.translation.text) } } : {}) };
}

const columns = {
  id: entries.id, kind: entries.kind, lang: entries.lang, langCode: entries.langCode,
  title: entries.title, body: entries.body, sourceHash: entries.sourceHash,
  placement: rootTopic.villageId, authorId: entries.authorId,
  handle: retainedAuthorColumn(entries.authorId, profiles.handle, "handle"),
};

// This gate also excludes hidden content from authors and moderators. Their
// ability to review a hidden post does not make it material for an AI question.
// Retained public posts can belong to the shared identity without a profile.
export async function readableQuestionPost(db: Db, id: number) {
  const [row] = await db.select({ id: entries.id, title: entries.title, village: villages }).from(entries).innerJoin(rootTopic, rootTopicOn()).leftJoin(villages, eq(villages.id, rootTopic.villageId)).leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(eq(entries.id, id), eq(entries.kind, "topic"), eq(entries.nushiDisabled, false), visibleWithTopic()));
  return row && row.village?.nushiEnabled !== false ? row : null;
}

// Limit text independently of its retrieval method, so a later search can use
// the same bounded materials, prompt and citation verifier.
export async function boundQuestionMaterials(inputs: readonly AiQuestionSource[], moreReplies = false, materialChars: number = AI_QUESTION_LIMITS.materialChars, projected = false): Promise<AiQuestionMaterials> {
  let remaining = materialChars;
  let truncated = moreReplies;
  const sources: AiQuestionSource[] = [];
  for (const raw of inputs) {
    const input = projected ? raw : await projectQuestionSource(raw);
    const translation = input.translation?.text.trim() ? input.translation : undefined;
    const translated = translation?.text;
    const originalCap = translated
      ? Math.min(AI_QUESTION_LIMITS.sourceChars, remaining - Math.min(translated.length, Math.ceil(remaining / 2)))
      : Math.min(AI_QUESTION_LIMITS.sourceChars, remaining);
    const original = clipQuestionText(input.original, originalCap);
    const text = translated ? clipQuestionText(translated, Math.min(AI_QUESTION_LIMITS.sourceChars, remaining - original.length)) : undefined;
    if (!original.trim() || (translated && !text?.trim())) { truncated = true; continue; }
    truncated ||= original.length < input.original.length || (translated !== undefined && text!.length < translated.length);
    remaining -= original.length + (text?.length ?? 0);
    const { translation: _translation, ...source } = input;
    sources.push({ ...source, original, ...(translation ? { translation: { ...translation, text: text! } } : {}) });
  }
  return { sources, scope: { sources: sources.length, replies: new Set(sources.filter(s => s.kind === "reply").map(s => s.id.replace(/-(title|body)$/, ""))).size, truncated } };
}

export async function postQuestionMaterials(db: Db, topicId: number, language: Lang, options: { topicOnly?: boolean; cap?: number; replyIds?: number[] } = {}): Promise<AiQuestionMaterials | null> {
  // Read the post and its visible replies from one statement snapshot. The
  // explicit id/thread predicate also retains the existing index paths.
  if (!await readableQuestionPost(db, topicId)) return null;
  const candidates = await db.select(columns).from(entries).innerJoin(rootTopic, rootTopicOn())
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(eq(rootTopic.id, topicId), options.topicOnly || options.replyIds?.length === 0 ? eq(entries.id, topicId) : or(eq(entries.id, topicId), and(eq(entries.threadId, topicId), options.replyIds?.length ? inArray(entries.id, options.replyIds) : undefined)), eq(rootTopic.nushiDisabled, false), visibleWithTopic()))
    .orderBy(sql`case when ${entries.kind} = 'topic' then 0 else 1 end`, asc(entries.createdAt), asc(entries.id))
    .limit(AI_QUESTION_LIMITS.replies + 2);
  const topic = candidates.find(row => row.id === topicId && row.kind === "topic");
  if (!topic) return null;
  const replies = candidates.filter(row => row.kind === "reply");
  const selected = replies.slice(0, AI_QUESTION_LIMITS.replies);
  const rows = [topic, ...selected];
  const [translations, locations] = await Promise.all([
    loadMdTranslations(db, rows.map(row => ({ id: row.id, lang: row.lang as SourceLang, sourceHash: row.sourceHash })), language),
    loadReplyLocations(db, [topicId], selected.map(row => row.id)),
  ]);
  const sources: AiQuestionSource[] = [];
  for (const row of rows) {
    const location = row.kind === "topic" ? { state: "visible" as const, href: `/t/${topicId}` } : locations.get(row.id);
    if (location?.state !== "visible") continue;
    const tr = translations.shown.get(row.id)?.[0];
    for (const field of ["title", "body"] as const) {
      const original = row[field];
      if (!original?.trim()) continue;
      const translated = field === "title" ? tr?.title : tr?.text;
      sources.push({
        id: `e-${row.id}-${field}`, kind: row.kind === "topic" ? "post" : "reply", field,
        author: authorLabel(row.handle), lang: row.langCode ?? row.lang, sourceHash: row.sourceHash,
        original, href: location.href, placement: row.placement, authorId: row.authorId,
        ...(tr && translated?.trim() ? { translation: { text: translated, lang: language, stale: tr.stale } } : {}),
      });
    }
  }
  const material = await readPostAiMaterial(db, topicId);
  if (material) sources.splice(topic.title ? 2 : 1, 0, { id: `m-${topicId}-${material.version}`, kind: "material", field: "body",
    placement: topic.placement, authorId: topic.authorId, author: material.author, lang: material.lang, original: material.body, href: `/t/${topicId}/ai-materials`, sourceHash: `${material.instanceId}:${material.version}`, ...(material.lang !== language ? { quoteLanguage: language } : {}) });
  return { ...await boundQuestionMaterials(sources, replies.length > selected.length, options.cap), targetPlacement: topic.placement };
}

export async function villageQuestionSource(db: Db, villageId: string, language: Lang): Promise<AiQuestionSource | null> {
  const material = await readVillageAiMaterial(db, villageId);
  const slug = await villageSlug(db, villageId);
  if (!material?.text || !slug) return null;
  return { id: `vm-${villageId}-${material.version}`, kind: "material", field: "body", author: slug.startsWith("@") ? slug : "Village owner",
    lang: material.langCode ?? material.lang, original: material.body, sourceHash: `${material.instanceId}:${material.version}`,
    href: slug.startsWith("@") ? `/v/personal/${slug.slice(1)}` : `/v/${slug}/nushi`, placement: villageId,
    ...(material.lang !== language ? { quoteLanguage: language } : {}) };
}

export async function questionVillage(db: Db, id: string) {
  if (!villagesEnabled()) return null;
  const [village] = await db.select().from(villages).where(eq(villages.id, id));
  return village && nushiAllowedInVillage(village) && await materialVillage(db, village) ? village : null;
}

// Recheck each topic's current placement and immutable author before selecting evidence.
async function villageTopicAllowed(db: Db, village: typeof villages.$inferSelect, topicId: number) {
  const row = await readableQuestionPost(db, topicId);
  if (!row?.village || row.village.endedAt) return false;
  if (row.village.id === village.id) return true;
  if (village.kind !== "personal" || !village.nushiCrossVillage || !["open", "invite_public"].includes(row.village.kind)) return false;
  const [topic] = await db.select({ author: entries.authorId }).from(entries).where(eq(entries.id, topicId));
  return topic?.author === village.ownerId;
}

export async function privateQuestionMaterials(db: Db, target: import("./ai-questions").AiQuestionTarget, language: Lang, query: string,
  options: { env: LlmEnv; now: Date; clock: () => Date; signal?: AbortSignal; workshop?: boolean }) {
  const post = target.kind === "post" ? await readableQuestionPost(db, target.id) : null;
  if (target.kind === "post" && !post) return null;
  const villageId = target.kind === "village" ? target.id : post?.village?.id;
  const village = villageId ? await questionVillage(db, villageId) : null;
  if (target.kind === "village" && !village) return options.workshop ? { sources: [], scope: { sources: 0, replies: 0, truncated: false }, targetPlacement: target.id } : null;
  const thread = target.kind === "post" ? await postQuestionMaterials(db, target.id, language,
    { cap: village ? AI_QUESTION_LIMITS.materialChars / 2 : undefined }) : null;
  if (!village) return thread;
  const queryText = clipQuestionText(query, 200);
  const ids = new Set<number>();
  const replyHits = new Map<number, number[]>();
  const addHit = (row: { id: number; threadId: number }) => {
    ids.add(row.threadId);
    if (row.id !== row.threadId) replyHits.set(row.threadId, [...new Set([...replyHits.get(row.threadId) ?? [], row.id])].slice(0, 5));
  };
  const cross = village.kind === "personal" && village.nushiCrossVillage;
  // Keep private questions out of SQL parameters, including query loggers.
  // Literal matching uses a bounded public candidate set in memory; semantic
  // search passes only a transient embedding to the database.
  const recent = (crossOwner?: string) => db.select({ id: entries.id, threadId: rootTopic.id, title: entries.title, body: entries.body })
    .from(entries).innerJoin(rootTopic, rootTopicOn()).innerJoin(villages, eq(villages.id, rootTopic.villageId))
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(visibleWithTopic(), eq(rootTopic.nushiDisabled, false), isNull(villages.endedAt),
      sql`${villages.nushiEnabled} is distinct from false`,
      crossOwner ? and(eq(entries.authorId, crossOwner), eq(entries.kind, "topic"), inArray(villages.kind, ["open", "invite_public"])) : eq(villages.id, village.id)))
    .orderBy(desc(entries.createdAt), desc(entries.id)).limit(60);
  const [localRows, crossRows] = await Promise.all([recent(), cross ? recent(village.ownerId!) : []]);
  const terms = [queryText, ...queryText.split(/\s+/u).filter(word => word.length >= 3).slice(0, 3)].filter(Boolean).map(term => term.toLowerCase());
  const matching = (rows: typeof localRows) => rows.filter(row => {
    const text = [row.title, row.body].filter(value => value !== null).join("\n").toLowerCase();
    return terms.some(term => text.includes(term));
  });
  for (const row of [...matching(localRows).slice(0, 10), ...matching(crossRows).slice(0, 10)]) addHit(row);
  const engine = resolveEmbeddingEngine(options.env);
  if (queryText) {
    const { result } = await meteredEngine(db, { ...options, purpose: "ask" }).embed(engine, { text: queryText, task: "query", signal: options.signal });
    if (isUsableEmbedding(result.vector)) {
      const local = closeResults(await findSimilar(db, result.vector, engine.model, 20, village.id), queryText);
      const external = cross ? closeResults(await findSimilar(db, result.vector, engine.model, 20, undefined, [], village.ownerId!), queryText) : [];
      for (let index = 0; index < Math.max(local.length, external.length); index++) {
        if (local[index]) addHit(local[index]);
        if (external[index]) addHit(external[index]);
      }
    }
  }
  // Keep a bounded recent sample even when there are no search matches.
  for (let index = 0; index < Math.max(localRows.length, crossRows.length); index++) {
    if (localRows[index]) addHit(localRows[index]);
    if (crossRows[index]) addHit(crossRows[index]);
  }
  if (target.kind === "post") ids.delete(target.id);
  const supplemental: AiQuestionSource[] = [];
  const shelf = await villageQuestionSource(db, village.id, language);
  if (shelf) supplemental.push(await projectQuestionSource(shelf));
  for (const id of [...ids].slice(0, 20)) {
    if (!await villageTopicAllowed(db, village, id)) continue;
    const local = (await readableQuestionPost(db, id))?.village?.id === village.id;
    const bundle = await postQuestionMaterials(db, id, language, { topicOnly: !local, replyIds: replyHits.get(id) ?? [] });
    if (bundle) supplemental.push(...bundle.sources.filter(source => source.placement === village.id || (cross && source.kind !== "reply" && source.authorId === village.ownerId)));
  }
  const remaining = AI_QUESTION_LIMITS.materialChars - (thread?.sources.reduce((sum, source) => sum + source.original.length + (source.translation?.text.length ?? 0), 0) ?? 0);
  const maxSources = (AI_QUESTION_LIMITS.replies + 1) * 2 + 1;
  const replyIds = new Set<string>();
  const replyCap = AI_QUESTION_LIMITS.replies - (thread?.scope.replies ?? 0);
  const eligible = supplemental.filter(source => {
    if (source.kind !== "reply") return true;
    const id = source.id.replace(/-(title|body)$/, "");
    if (replyIds.has(id)) return true;
    if (replyIds.size >= replyCap) return false;
    replyIds.add(id);
    return true;
  }).slice(0, maxSources - (thread?.sources.length ?? 0));
  const more = await boundQuestionMaterials(eligible, eligible.length < supplemental.length || ids.size > 20 || localRows.length === 60 || crossRows.length === 60, remaining, true);
  return { targetPlacement: village.id, sources: [...thread?.sources ?? [], ...more.sources], scope: { sources: (thread?.scope.sources ?? 0) + more.scope.sources, replies: (thread?.scope.replies ?? 0) + more.scope.replies, truncated: !!thread?.scope.truncated || more.scope.truncated } };
}

// Re-read the exact source, independently of search ranking or newly published posts.
export async function privateSourcesCurrent(db: Db, target: import("./ai-questions").AiQuestionTarget, materials: AiQuestionMaterials, language: Lang, answer?: import("./ai-questions").AiQuestionAnswer, workshop = false) {
  const targetPost = target.kind === "post" ? await readableQuestionPost(db, target.id) : null;
  if (target.kind === "post" && !targetPost) return false;
  const villageId = target.kind === "village" ? target.id : targetPost?.village?.id;
  const village = villageId ? await questionVillage(db, villageId) : null;
  if (target.kind === "village" && !village && !(workshop && materials.sources.length === 0)) return false;
  if ((villageId ?? null) !== (materials.targetPlacement ?? null)) return false;
  const bundles = new Map<number, AiQuestionMaterials | null>();
  for (const before of materials.sources) {
    const translated = before.translation && (!answer || answer.citations.some(c => c.sourceId === before.id && c.translation && !c.translation.generated));
    let after: AiQuestionSource | undefined;
    if (before.id.startsWith("vm-")) {
      if (!village || village.id !== before.placement) return false;
      const shelf = await villageQuestionSource(db, village.id, language);
      after = shelf ? await projectQuestionSource(shelf) : undefined;
    } else {
      const id = Number(/^(?:e|m)-(\d+)-/.exec(before.id)?.[1]);
      const [entry] = await db.select({ threadId: entries.threadId }).from(entries).where(eq(entries.id, id));
      if (!entry) return false;
      const topicId = entry.threadId ?? id;
      if (!(target.kind === "post" && target.id === topicId) && (!village || !await villageTopicAllowed(db, village, topicId))) return false;
      // Cross-village evidence must belong to the owner and be a topic field or its supplement.
      if (village && before.placement !== village.id && !(target.kind === "post" && target.id === topicId) && before.kind === "reply") return false;
      if (!bundles.has(topicId)) {
        const isThread = target.kind === "post" && target.id === topicId;
        const replyIds = materials.sources.filter(source => source.kind === "reply").map(source => Number(/^e-(\d+)-/.exec(source.id)?.[1]));
        bundles.set(topicId, await postQuestionMaterials(db, topicId, language, { replyIds: isThread ? undefined : replyIds }));
      }
      after = bundles.get(topicId)?.sources.find(source => source.id === before.id);
    }
    if (!after || before.id !== after.id || before.placement !== after.placement || before.authorId !== after.authorId ||
      before.sourceHash !== after.sourceHash || before.author !== after.author || before.lang !== after.lang || !after.original.startsWith(before.original) ||
      (translated && (!after.translation || !before.translation || !after.translation.text.startsWith(before.translation.text) || after.translation.stale !== before.translation.stale))) return false;
  }
  return true;
}
