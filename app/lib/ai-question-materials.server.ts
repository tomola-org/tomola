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

async function projectSources(inputs: readonly AiQuestionSource[]) {
  const projected: AiQuestionSource[] = [];
  for (const input of inputs) projected.push(await projectQuestionSource(input));
  return projected;
}

// Limit text independently of its retrieval method, so a later search can use
// the same bounded materials, prompt and citation verifier.
export async function boundQuestionMaterials(inputs: readonly AiQuestionSource[], moreReplies = false, materialChars: number = AI_QUESTION_LIMITS.materialChars, projected = false): Promise<AiQuestionMaterials> {
  return limitSources(projected ? inputs : await projectSources(inputs), moreReplies, materialChars);
}

function limitSources(inputs: readonly AiQuestionSource[], moreReplies: boolean, materialChars: number, shares?: Map<AiQuestionSource, number>): AiQuestionMaterials {
  let remaining = materialChars;
  let truncated = moreReplies;
  const sources: AiQuestionSource[] = [];
  for (const input of inputs) {
    const available = shares?.get(input) ?? remaining;
    const translation = input.translation?.text.trim() ? input.translation : undefined;
    const translated = translation?.text;
    const originalCap = translated
      ? Math.min(AI_QUESTION_LIMITS.sourceChars, available - Math.min(translated.length, Math.ceil(available / 2)))
      : Math.min(AI_QUESTION_LIMITS.sourceChars, available);
    const original = clipQuestionText(input.original, originalCap);
    const text = translated ? clipQuestionText(translated, Math.min(AI_QUESTION_LIMITS.sourceChars, available - original.length)) : undefined;
    if (!original.trim() || (translated && !text?.trim())) { truncated = true; continue; }
    truncated ||= original.length < input.original.length || (translated !== undefined && text!.length < translated.length);
    remaining -= original.length + (text?.length ?? 0);
    const { translation: _translation, ...source } = input;
    sources.push({ ...source, original, ...(translation ? { translation: { ...translation, text: text! } } : {}) });
  }
  return { sources, scope: { sources: sources.length, replies: new Set(sources.filter(s => s.kind === "reply").map(s => s.id.replace(/-(title|body)$/, ""))).size, truncated } };
}

// Only redistribute when the selected discussion would overflow. Reserve half
// for the post and supplement and half for replies. Either can use the other's
// spare space. Within each group short sources release their unused share first.
function threadShares(sources: AiQuestionSource[], cap: number, matched: ReadonlySet<string>) {
  const length = (s: AiQuestionSource) => Math.min(s.original.length, AI_QUESTION_LIMITS.sourceChars)
    + Math.min(s.translation?.text.length ?? 0, AI_QUESTION_LIMITS.sourceChars);
  const post = sources.filter(s => s.kind !== "reply");
  const replies = sources.filter(s => s.kind === "reply");
  const total = (group: AiQuestionSource[]) => group.reduce((sum, s) => sum + length(s), 0);
  const postChars = total(post), replyChars = total(replies);
  if (!replies.length || postChars + replyChars <= cap) return;
  const shares = new Map<AiQuestionSource, number>();
  function divide(group: AiQuestionSource[], budget: number, matches?: ReadonlySet<string>) {
    // A matched reply gets two shares. Keep the even split if weighting
    // could leave a field without room for one full Unicode character.
    const weighted = matches?.size && budget >= (group.length + matches.size) * (group.some(s => s.translation) ? 4 : 2);
    const weight = (source: AiQuestionSource) => weighted && matches.has(source.id) ? 2 : 1;
    let units = weighted ? group.length + matches.size : group.length;
    // Satisfy the smallest demand per share first to release spare space.
    group.sort((a, b) => length(a) / weight(a) - length(b) / weight(b));
    for (const source of group) {
      const share = Math.min(length(source), Math.floor(budget * weight(source) / units));
      shares.set(source, share);
      budget -= share;
      units -= weight(source);
    }
  }
  const postBudget = Math.min(postChars, Math.max(Math.ceil(cap / 2), cap - replyChars));
  divide(post, postBudget);
  divide(replies, cap - postBudget, matched);
  return shares;
}

const readableThread = (topicId: number) => and(eq(rootTopic.id, topicId), eq(rootTopic.nushiDisabled, false), visibleWithTopic());

// Reserve the opening and the latest replies before ranking the middle. Keep
// private words in memory, including when matching a displayed translation.
// Keep match references across batches so we can compute document frequencies
// over the whole middle without retaining the text or reading it again.
async function selectThreadReplies(db: Db, topicId: number, language: Lang, query: string, signal?: AbortSignal) {
  const limit = AI_QUESTION_LIMITS.replies;
  const filter = and(readableThread(topicId), eq(entries.threadId, topicId), eq(entries.kind, "reply"));
  const rows = await db.select({ id: entries.id }).from(entries).innerJoin(rootTopic, rootTopicOn())
    .where(filter).orderBy(asc(entries.createdAt), asc(entries.id));
  const ids = rows.map(row => row.id);
  if (ids.length <= limit) return { ids, more: false };

  const first = Math.floor(limit / 5);
  const recent = Math.floor(limit * 3 / 10);
  const middle = ids.slice(first, -recent).reverse();
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
  const words = new Intl.Segmenter(language, { granularity: "word" }).segment(normalize(query));
  type Candidate = { score: number; norm: number };
  const hits = new Map<string, Candidate[]>();
  for (const word of words) if (word.isWordLike) hits.set(word.segment, []);
  const candidates = new Map<number, Candidate>();
  const score = (id: number) => candidates.get(id)?.score ?? 0;
  if (hits.size) {
    for (let i = 0; i < middle.length; i += limit) {
      signal?.throwIfAborted();
      const batch = await db.select({ id: entries.id, body: entries.body, lang: entries.lang, sourceHash: entries.sourceHash })
        .from(entries).innerJoin(rootTopic, rootTopicOn()).where(and(filter, inArray(entries.id, middle.slice(i, i + limit))));
      signal?.throwIfAborted();
      const translations = await loadMdTranslations(db, batch.map(row => ({ id: row.id, lang: row.lang as SourceLang, sourceHash: row.sourceHash })), language);
      signal?.throwIfAborted();
      for (const row of batch) {
        const text = normalize([row.body, translations.shown.get(row.id)?.[0]?.text].join("\n"));
        const candidate = { score: 0, norm: Math.sqrt(text.length) };
        candidates.set(row.id, candidate);
        for (const [term, matches] of hits) if (text.includes(term)) matches.push(candidate);
      }
    }
    // Count a term once per reply across both languages. Normalize by the
    // square root of text length to discount incidental matches in long replies.
    for (const matches of hits.values()) {
      if (!matches.length) continue;
      const idf = Math.log(candidates.size / matches.length);
      for (const candidate of matches) candidate.score += idf / candidate.norm;
    }
    // A stable sort lets recent replies take tied and unclaimed places.
    middle.sort((a, b) => score(b) - score(a));
  }
  const chosen = middle.slice(0, limit - first - recent);
  const matched = new Set(chosen.filter(id => score(id) > 0));
  return { ids: [...ids.slice(0, first), ...chosen, ...ids.slice(-recent)], more: true, matched };
}

type PostOptions = { topicOnly?: boolean; cap?: number; replyIds?: number[]; query?: string; signal?: AbortSignal };

async function readPostSources(db: Db, topicId: number, language: Lang, options: PostOptions) {
  if (!await readableQuestionPost(db, topicId)) return null;
  const selectedIds = options.topicOnly ? [] : options.replyIds;
  const { ids, more, matched } = selectedIds === undefined
    ? await selectThreadReplies(db, topicId, language, options.query ?? "", options.signal)
    : { ids: selectedIds.slice(0, AI_QUESTION_LIMITS.replies), more: selectedIds.length > AI_QUESTION_LIMITS.replies, matched: undefined };
  // Read the final post and replies from one statement snapshot, rechecking
  // visibility and restoring chronological order independently of ranking.
  const rows = await db.select(columns).from(entries).innerJoin(rootTopic, rootTopicOn())
    .leftJoin(profiles, eq(profiles.userId, entries.authorId))
    .where(and(readableThread(topicId), or(eq(entries.id, topicId), and(eq(entries.threadId, topicId), inArray(entries.id, ids)))))
    .orderBy(sql`case when ${entries.kind} = 'topic' then 0 else 1 end`, asc(entries.createdAt), asc(entries.id));
  const topic = rows.find(row => row.id === topicId && row.kind === "topic");
  if (!topic) return null;
  const selected = rows.filter(row => row.kind === "reply");
  const [translations, locations] = await Promise.all([
    loadMdTranslations(db, rows.map(row => ({ id: row.id, lang: row.lang as SourceLang, sourceHash: row.sourceHash })), language),
    loadReplyLocations(db, [topicId], selected.map(row => row.id)),
  ]);
  const sources: AiQuestionSource[] = [];
  const matchedSources = new Set<string>();
  for (const row of rows) {
    const location = row.kind === "topic" ? { state: "visible" as const, href: `/t/${topicId}` } : locations.get(row.id);
    if (location?.state !== "visible") continue;
    const tr = translations.shown.get(row.id)?.[0];
    for (const field of ["title", "body"] as const) {
      const original = row[field];
      if (!original?.trim()) continue;
      const translated = field === "title" ? tr?.title : tr?.text;
      const id = `e-${row.id}-${field}`;
      if (matched?.has(row.id)) matchedSources.add(id);
      sources.push({
        id, kind: row.kind === "topic" ? "post" : "reply", field,
        author: authorLabel(row.handle), lang: row.langCode ?? row.lang, sourceHash: row.sourceHash,
        original, href: location.href, placement: row.placement, authorId: row.authorId,
        ...(tr && translated?.trim() ? { translation: { text: translated, lang: language, stale: tr.stale } } : {}),
      });
    }
  }
  const material = await readPostAiMaterial(db, topicId);
  if (material) sources.splice(topic.title ? 2 : 1, 0, { id: `m-${topicId}-${material.version}`, kind: "material", field: "body",
    placement: topic.placement, authorId: topic.authorId, author: material.author, lang: material.lang, original: material.body, href: `/t/${topicId}/ai-materials`, sourceHash: `${material.instanceId}:${material.version}`, ...(material.lang !== language ? { quoteLanguage: language } : {}) });
  return { sources: await projectSources(sources), more, matchedSources, targetPlacement: topic.placement };
}

export async function postQuestionMaterials(db: Db, topicId: number, language: Lang, options: PostOptions = {}): Promise<AiQuestionMaterials | null> {
  const post = await readPostSources(db, topicId, language, options);
  if (!post) return null;
  const cap = options.cap ?? AI_QUESTION_LIMITS.materialChars;
  const shares = options.replyIds ? undefined : threadShares(post.sources, cap, post.matchedSources);
  return { ...limitSources(post.sources, post.more, cap, shares), targetPlacement: post.targetPlacement };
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
    { query, signal: options.signal, cap: village ? AI_QUESTION_LIMITS.materialChars / 2 : undefined }) : null;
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
  const bundles = new Map<number, Awaited<ReturnType<typeof readPostSources>>>();
  const replyIds = materials.sources.filter(source => source.kind === "reply").map(source => Number(/^e-(\d+)-/.exec(source.id)?.[1]));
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
        // Recheck the actual excerpts against full text, without reranking or
        // redistributing their budgets after new replies or translations arrive.
        bundles.set(topicId, await readPostSources(db, topicId, language, { replyIds }));
      }
      after = bundles.get(topicId)?.sources.find(source => source.id === before.id);
    }
    if (!after || before.id !== after.id || before.placement !== after.placement || before.authorId !== after.authorId ||
      before.sourceHash !== after.sourceHash || before.author !== after.author || before.lang !== after.lang || !after.original.startsWith(before.original) ||
      (translated && (!after.translation || !before.translation || !after.translation.text.startsWith(before.translation.text) || after.translation.stale !== before.translation.stale))) return false;
  }
  return true;
}
