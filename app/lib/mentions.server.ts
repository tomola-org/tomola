import { withMarkdownPersistedRead, withMarkdownRead } from "./markdown-budget.server";
import { and, eq, gt, inArray, isNotNull, isNull, notExists, or, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries, entryMentionSnapshots, entryRevisions, profiles, translations, type SavedMentionBinding } from "~/lib/db/schema";
import { handleKey } from "~/lib/handles";
import { tokenPrefixes } from "~/lib/mention-syntax";
import { frozenMentionKey, matchMentions, mentionSpellings, mentionTokens, splitMentions, type MentionTarget, type MentionTargets } from "~/lib/mentions-md.server";

// The members that the mentions in some Markdown bodies can name: one query for all the bodies. Every prefix of every candidate run (2 to 30 characters) is
// turned into its handle_key and looked up; the longest prefix that is a member decides (mentions-md.server.ts). A body without a sigil costs no query.
// There is no rule about who may be named: a suspended member is named like anyone else, a member that does not exist is not in the map.
// The keys of one query are cut into chunks of this size (50 candidates x 29 prefixes is at most 1,450 for one body).
const KEYS_PER_QUERY = 2000;

export async function resolveMentionTargets(db: Db, markdown: string | readonly string[]): Promise<MentionTargets> {
  const bodies = typeof markdown === "string" ? [markdown] : markdown;
  const keys = new Set<string>();
  for (const body of bodies) {
    for (const token of (await mentionTokens(body))) for (const prefix of tokenPrefixes(token)) keys.add(handleKey(prefix));
  }
  const out = new Map<string, MentionTarget>();
  const all = [...keys];
  for (let i = 0; i < all.length; i += KEYS_PER_QUERY) {
    const rows = await db
      .select({ key: profiles.handleKey, handle: profiles.handle, userId: profiles.userId, publicId: profiles.publicId })
      .from(profiles)
      .where(inArray(profiles.handleKey, all.slice(i, i + KEYS_PER_QUERY)));
    for (const row of rows) out.set(row.key, { handle: row.handle, userId: row.userId, publicId: row.publicId });
  }
  return out;
}

// For a translation of `source`: the targets to render the translation with (only the members that the source names), and the mentions of the source as written
// ("@hana"; the quoted ones too: they are shown as mentions), which the translation must keep (TranslationRequest.mentions).
export async function resolveSourceMentions(db: Db, source: string, entryId?: number): Promise<{ targets: MentionTargets; mentions: string[]; mentionRevision?: number }> {
  if (entryId !== undefined) {
    const saved = (await resolveSourceSnapshotsFor(db, [entryId])).get(entryId);
    const targets = saved?.source === source ? saved.mentions : new Map();
    return { targets, mentions: (await withMarkdownRead(() => matchMentions(source, targets))).map(m => m.text), mentionRevision: saved?.mentionRevision };
  }
  // Unsaved previews and parser utilities may resolve current names. Stored entries always pass entryId.
  const found = (await matchMentions(source, await resolveMentionTargets(db, source)));
  return { targets: new Map(found.map(m => [m.key, { handle: m.handle, userId: m.userId, publicId: m.publicId }])), mentions: found.map(m => m.text) };
}

export type SourceMentionSnapshot = { entryId: number; source: string; sourceHash: string | null; mentionRevision: number; mentions: MentionTargets };

// Missing snapshots cannot establish who held a name at publication. Also freeze
// these spellings on the next edit, so a title-only edit cannot redirect them.
async function unresolvedBindings(body: string): Promise<SavedMentionBinding[]> {
  return (await withMarkdownPersistedRead(() => mentionSpellings(body))).map(spelling => ({ spelling, userId: null, prefix: null }));
}

export async function readMentionBindings(db: Db, entryId: number, revision: number, body?: string): Promise<SavedMentionBinding[]> {
  const [row] = await db.select({ bindings: entryMentionSnapshots.bindings }).from(entryMentionSnapshots)
    .where(and(eq(entryMentionSnapshots.entryId, entryId), eq(entryMentionSnapshots.revision, revision)));
  return row?.bindings ?? (body ? unresolvedBindings(body) : []);
}

// Call inside the source write transaction. Keep each exact spelling, including a failed resolution.
async function bindMentionSpellingsImplementation(db: Db, body: string, previous: readonly SavedMentionBinding[] = []): Promise<SavedMentionBinding[]> {
  // Resolution reads one namespace snapshot; it does not claim a name or need its exclusive claim lock.
  const prior = new Map(previous.map(binding => [binding.spelling, binding]));
  const spellings = (await mentionSpellings(body));
  const fresh = spellings.filter(spelling => !prior.has(spelling));
  const live = await resolveMentionTargets(db, fresh.join(" "));
  return spellings.map(spelling => {
    const inherited = prior.get(spelling);
    if (inherited) return inherited;
    const match = splitMentions(spelling, live).find(piece => typeof piece !== "string");
    return { spelling, prefix: match ? match.text.slice(1) : null, userId: match?.userId ?? null };
  });
}

// Before the first edit the current source and its frozen bindings can
// prove a legacy translation's origin. Do not trust old cached links on an
// edited post, even when a later version has the identical source hash.
const onlyOriginalSource = sql`${entries.mentionRevision} = 0 and ${entryMentionSnapshots.revision} = 0
  and ${entries.sourceHash} = ${entryMentionSnapshots.sourceHash}
  and not exists (select 1 from ${entryRevisions} where ${entryRevisions.entryId} = ${entries.id})`;

export const cacheableTranslationSource = sql<boolean>`(${isNotNull(translations.mentionRevision)} or exists (
  select 1 from ${entries} inner join ${entryMentionSnapshots} on ${entries.id} = ${entryMentionSnapshots.entryId}
  where ${entries.id} = ${translations.entryId} and ${entries.sourceHash} = ${translations.sourceHash} and ${onlyOriginalSource}
))`;
export const translationHtml = sql<string | null>`case when ${cacheableTranslationSource} then ${translations.html} end`;

type SnapshotRequest = { id: number; entryId: number; sourceHash: string | null; mentionRevision: number | null };

export async function resolveTranslationMentionsFor(db: Db, rows: readonly SnapshotRequest[]): Promise<Map<number, MentionTargets>> {
  const out = new Map<number, MentionTargets>();
  if (!rows.length) return out;
  // One bounded parameter per set, including large exports. Fetch just the
  // requested pairs, not the body or all revisions of a frequently edited post.
  const table = entryMentionSnapshots;
  const exact = rows.filter(row => row.mentionRevision !== null).map(row => ({ id: row.entryId, rev: row.mentionRevision }));
  const legacy = rows.filter(row => row.mentionRevision === null && row.sourceHash !== null).map(row => ({ id: row.entryId, hash: row.sourceHash }));
  const byRevision = new Map<string, SavedMentionBinding[]>();
  if (exact.length) {
    const snapshots = await db.select({ id: table.entryId, revision: table.revision, bindings: table.bindings }).from(table)
      .where(sql`(${table.entryId}, ${table.revision}) in (select id, rev from jsonb_to_recordset(${JSON.stringify(exact)}::jsonb) as requested(id bigint, rev integer))`);
    for (const saved of snapshots) byRevision.set(`${saved.id}:${saved.revision}`, saved.bindings);
  }
  if (legacy.length) {
    // A single matching snapshot is not proof: an earlier occurrence of the
    // same text could have lost its bindings or even its source hash.
    const snapshots = await db.select({ id: table.entryId, hash: table.sourceHash, bindings: table.bindings }).from(table)
      .innerJoin(entries, eq(entries.id, table.entryId))
      .where(and(
        sql`(${table.entryId}, ${table.sourceHash}) in (select id, hash from jsonb_to_recordset(${JSON.stringify(legacy)}::jsonb) as requested(id bigint, hash text))`,
        onlyOriginalSource,
      ));
    for (const saved of snapshots) byRevision.set(`${saved.id}:hash:${saved.hash}`, saved.bindings);
  }
  const bindings = rows.map(row => byRevision.get(row.mentionRevision === null
    ? `${row.entryId}:hash:${row.sourceHash}`
    : `${row.entryId}:${row.mentionRevision}`) ?? []);
  const people = await publicIdsForBindings(db, bindings);
  for (const [index, row] of rows.entries()) out.set(row.id, bindTargets(bindings[index], people));
  return out;
}

async function publicIdsForBindings(db: Db, groups: readonly (readonly SavedMentionBinding[])[]): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const group of groups) for (const binding of group) if (binding.userId !== null) ids.add(binding.userId);
  const byId = new Map<string, string>();
  const all = [...ids];
  for (let i = 0; i < all.length; i += KEYS_PER_QUERY) {
    const people = await db.select({ userId: profiles.userId, publicId: profiles.publicId }).from(profiles)
      .where(inArray(profiles.userId, all.slice(i, i + KEYS_PER_QUERY)));
    for (const person of people) byId.set(person.userId, person.publicId);
  }
  return byId;
}

export async function targetsForBindings(db: Db, bindings: readonly SavedMentionBinding[]): Promise<MentionTargets> {
  return bindTargets(bindings, await publicIdsForBindings(db, [bindings]));
}

function bindTargets(bindings: readonly SavedMentionBinding[], byId: ReadonlyMap<string, string>): MentionTargets {
  const targets = new Map<string, MentionTarget>();
  const normalized = new Map<string, MentionTarget | null>();
  for (const binding of bindings) {
    const target: MentionTarget = { handle: binding.prefix ? handleKey(binding.prefix) : "", userId: binding.userId ?? "", prefix: binding.prefix,
      ...(binding.userId && byId.has(binding.userId) ? { publicId: byId.get(binding.userId)! } : {}) };
    targets.set(frozenMentionKey(binding.spelling), target);
    if (binding.prefix && binding.userId) {
      const key = handleKey(binding.prefix);
      const old = normalized.get(key);
      normalized.set(key, normalized.has(key) && old?.userId !== target.userId ? null : target);
    }
  }
  // Translations may normalize width/case. Resolve that variation only when its source destination is unambiguous.
  for (const [key, target] of normalized) if (target) targets.set(key, target);
  return targets;
}

export async function storeMentionSnapshot(db: Db, input: { entryId: number; revision: number; sourceHash: string | null; bindings: SavedMentionBinding[] }): Promise<MentionTargets> {
  // Keep the old NOT NULL column compatible without copying the source.
  await db.insert(entryMentionSnapshots).values({ ...input, body: "" });
  return targetsForBindings(db, input.bindings);
}

export async function resolveSavedMentionsFor(db: Db, rows: readonly { id: number; mentionRevision: number }[]): Promise<Map<number, MentionTargets>> {
  return resolveTranslationMentionsFor(db, rows.map(row => ({ ...row, entryId: row.id, sourceHash: null })));
}

// Read the source snapshot with its targets, so a translation cache save can reject an overlapping source edit.
export async function resolveSourceSnapshotsFor(db: Db, entryIds: readonly number[]): Promise<Map<number, SourceMentionSnapshot>> {
  const out = new Map<number, SourceMentionSnapshot>();
  if (entryIds.length === 0) return out;
  const rows = await db.select({ id: entries.id, body: entries.body, sourceHash: entries.sourceHash, mentionRevision: entries.mentionRevision, bindings: entryMentionSnapshots.bindings })
    .from(entries).leftJoin(entryMentionSnapshots, and(eq(entryMentionSnapshots.entryId, entries.id), eq(entryMentionSnapshots.revision, entries.mentionRevision)))
    .where(inArray(entries.id, [...entryIds]));
  const people = await publicIdsForBindings(db, rows.map(row => row.bindings ?? []));
  for (const row of rows) out.set(row.id, { entryId: row.id, source: row.body, sourceHash: row.sourceHash, mentionRevision: row.mentionRevision, mentions: bindTargets(row.bindings ?? [], people) });
  return out;
}

// Explicit repair only. Scan identifiers, take the same root -> entry -> history
// locks as deletion, then read the still-live missing sources in a new statement.
// No transaction keeps a pre-lock copy of the source or resolves today's handles.
export async function backfillMentionSnapshots(db: Db): Promise<number> {
  const missing = (id: typeof entries.id | typeof entryRevisions.entryId, rev: typeof entries.mentionRevision | typeof entryRevisions.mentionRevision) =>
    notExists(db.select({ one: sql`1` }).from(entryMentionSnapshots)
      .where(and(eq(entryMentionSnapshots.entryId, id), eq(entryMentionSnapshots.revision, rev))));
  const missingCurrent = missing(entries.id, entries.mentionRevision);
  const missingHistory = and(isNull(entryRevisions.deletedAt), missing(entryRevisions.entryId, entryRevisions.mentionRevision));
  let after = 0, count = 0;
  for (;;) {
    const page = await db.select({ id: entries.id, root: entries.threadId }).from(entries)
      .where(and(gt(entries.id, after), isNull(entries.deletedAt), or(missingCurrent, inArray(entries.id, db.select({ id: entryRevisions.entryId }).from(entryRevisions).where(missingHistory)))))
      .orderBy(entries.id).limit(100);
    if (!page.length) return count;
    after = page[page.length - 1].id;
    count += await db.transaction(async tx => {
      const roots = [...new Set(page.map(row => row.root ?? row.id))];
      const ids = page.map(row => row.id);
      await tx.select({ id: entries.id }).from(entries).where(inArray(entries.id, roots)).orderBy(entries.id).for("no key update");
      const live = await tx.select({ id: entries.id }).from(entries)
        .where(and(inArray(entries.id, ids), isNull(entries.deletedAt))).orderBy(entries.id).for("no key update");
      const liveIds = live.map(row => row.id);
      const current = await tx.select({ entryId: entries.id, revision: entries.mentionRevision, body: entries.body, sourceHash: entries.sourceHash }).from(entries)
        .where(and(inArray(entries.id, liveIds), missingCurrent));
      const old = await tx.select({ entryId: entryRevisions.entryId, revision: entryRevisions.mentionRevision, body: entryRevisions.body, sourceHash: sql<null>`null` })
        .from(entryRevisions).where(and(inArray(entryRevisions.entryId, liveIds), missingHistory)).orderBy(entryRevisions.id).for("update");
      // Historical rows do not record the language used to compute the hash.
      const sources = [...current, ...old];
      let inserted = 0;
      for (let i = 0; i < sources.length; i += 100) {
        const values = [];
        for (const { body, ...key } of sources.slice(i, i + 100)) {
          values.push({ ...key, body: "", bindings: await unresolvedBindings(body) });
        }
        const saved = await tx.insert(entryMentionSnapshots).values(values)
          .onConflictDoNothing().returning({ id: entryMentionSnapshots.entryId });
        inserted += saved.length;
      }
      return inserted;
    });
  }
}

export function bindMentionSpellings(...args: Parameters<typeof bindMentionSpellingsImplementation>): ReturnType<typeof bindMentionSpellingsImplementation> {
  return withMarkdownPersistedRead(() => bindMentionSpellingsImplementation(...args));
}
