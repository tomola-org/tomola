import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "./db/client.server";
import { entries, topicMoves, villages } from "./db/schema";
import { getWriter } from "./members.server";
import { postingVillageName } from "./village-name";
import type { VillageReader } from "./village-translation-view";
import { localizeVillage } from "./village-translations.server";
import { villagesEnabled } from "./villages-enabled.server";
import { lockVillageProfile, postingVillages, publicPostVillageCondition, villageForTopic } from "./villages.server";

// Leaving a public village does not transfer authorship. Only the new place
// requires current membership. Replies have no independent destination.
async function movableTopic(db: Db, topicId: number, tx?: Tx) {
  const latest = db.select({ id: topicMoves.id }).from(topicMoves)
    .where(eq(topicMoves.topicId, topicId)).orderBy(desc(topicMoves.id)).limit(1);
  const query = db.select({
    authorId: entries.authorId, title: entries.title, hash: entries.sourceHash,
    village: villages, lastMove: sql<number | null>`(${latest})`,
  }).from(entries).innerJoin(villages, eq(entries.villageId, villages.id))
    .where(and(eq(entries.id, topicId), eq(entries.kind, "topic"),
      isNull(entries.deletedAt), isNull(entries.hiddenAt), publicPostVillageCondition()));
  const [row] = await (tx ? query.for("no key update", { of: entries }) : query);
  if (!row) return null;
  // The sequence also catches a move away and back while the form was open.
  const version = JSON.stringify([topicId, row.village.slug, row.lastMove, row.hash]);
  return { ...row, version };
}

export async function topicMoveOptions(db: Db, userId: string, topicId: number, reader: VillageReader) {
  if (!villagesEnabled()) return null;
  const row = await movableTopic(db, topicId);
  if (!row || row.authorId !== userId) return null;
  const { choices, ownHandle } = await postingVillages(db, userId, undefined, { repair: false, reader });
  const slug = row.village.kind === "personal" ? `@${ownHandle}` : row.village.slug;
  const source = choices.find(choice => choice.slug === slug) ?? await localizeVillage(db, row.village, reader);
  const name = postingVillageName(source, ownHandle);
  return {
    title: row.title, version: row.version,
    current: source.kind === "personal" ? name : `${name} (/v/${slug})`,
    choices: choices.flatMap(choice => choice.slug && choice.slug !== slug
      ? [{ slug: choice.slug, name: postingVillageName(choice, ownHandle) }] : []),
  };
}

type MoveResult = { ok: true } | { ok: false; error: "not_found" | "forbidden" | "conflict" | "village_required" };

export async function moveTopic(db: Db, userId: string, topicId: number, version: string, slug: string): Promise<MoveResult> {
  if (!villagesEnabled()) return { ok: false, error: "not_found" };
  return db.transaction<MoveResult>(async tx => {
    // Use the posting lock order: member, topic, destination. Joining, leaving
    // and removing a member all serialize on this same profile.
    if (!await lockVillageProfile(tx, userId) || !(await getWriter(tx, userId)).ok) return { ok: false, error: "forbidden" };
    const row = await movableTopic(tx, topicId, tx);
    if (!row) return { ok: false, error: "not_found" };
    if (row.authorId !== userId) return { ok: false, error: "forbidden" };
    if (row.version !== version) return { ok: false, error: "conflict" };
    const target = typeof slug === "string" && slug.trim() ? await villageForTopic(tx, userId, slug) : null;
    if (!target || target.id === row.village.id) return { ok: false, error: "village_required" };

    await tx.insert(topicMoves).values({ topicId, fromVillageId: row.village.id, toVillageId: target.id });
    // Match the millisecond precision of the change feed's cursor.
    await tx.update(entries).set({ villageId: target.id,
      metaChangedAt: sql`greatest(${entries.metaChangedAt}, date_trunc('milliseconds', statement_timestamp()))`,
    }).where(eq(entries.id, topicId));
    return { ok: true };
  });
}
