import { readSessionEvidence, type SessionEvidence } from "~/lib/auth/login-reauthentication.server";
import { and, asc, between, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { isSharedVillageKind } from "./villages";
import { villagesEnabled } from "./villages-enabled.server";
import type { Db } from "./db/client.server";
import { entries, entryEmbeddings, entryMentionSnapshots, entryRevisions, jobs, memberSignatures, translationReports, translationRevisions, translations, user, topicMoves, villages } from "./db/schema";
import { canReadReviewData, hasOpenEntryAppeal, hasReviewCopy, isolatedReviewCopies, protectedRevision, reviewContents } from "./revision-protection.server";
import { discardPaidTranslationCalls } from "./jobs/paid-translation.server";
import { eraseRevisionNushiCopies } from "./nushi-retention.server";
import { SOURCE_LANGS } from "./languages";
import { sourceHash } from "./source-hash.server";
import { canSeeHidden, getViewer } from "./roles.server";
import { publicTopicPlace, rootTopic, rootTopicOn } from "./visibility.server";

export function historyPath(kind: string, id: number): string { return `/${kind === "topic" ? "t" : "c"}/${id}/history`; }

// Resolve current public slugs so corrections to a village are respected.
// A personal endpoint carries neither a handle nor an internal identifier.
type MovePlace = { kind: string; slug: string | null };
function movePlace(place: MovePlace) {
  if (place.kind === "personal") return null;
  return isSharedVillageKind(place.kind) && place.slug ? place.slug : undefined;
}

async function readMoves(db: Db, id: number) {
  const from = alias(villages, "move_from"), to = alias(villages, "move_to");
  const moves = await db.select({
    at: topicMoves.movedAt, from: { kind: from.kind, slug: from.slug }, to: { kind: to.kind, slug: to.slug },
  }).from(topicMoves).innerJoin(from, eq(from.id, topicMoves.fromVillageId)).innerJoin(to, eq(to.id, topicMoves.toVillageId))
    .where(eq(topicMoves.topicId, id)).orderBy(asc(topicMoves.id));
  return moves.flatMap(row => {
    const source = movePlace(row.from), destination = movePlace(row.to);
    if (source === undefined || destination === undefined) return [];
    return [{ at: row.at.toISOString(), from: source, to: destination }];
  });
}

export type HistoryVersion = { id: string; at: string; current: boolean; deleted: boolean; protected: boolean; reviewCopy: boolean };
export type EntryHistory = {
  id: number; kind: string; threadId: number; owner: boolean; path: string;
  versions: HistoryVersion[];
  moves: Awaited<ReturnType<typeof readMoves>>;
  selected: (HistoryVersion & { title: string | null; body: string; previous: { title: string | null; body: string } | null }) | null;
};

// The index never carries text. Review copies can only be selected explicitly
// on the reviewer's history screen and never participate in comparisons.
export function readEntryHistory(db: Db, id: number, viewerId: string | null, evidence: SessionEvidence, version?: string, screen = false, sessionId?: string): Promise<EntryHistory | null> {
  // One snapshot keeps current text, revision times and tombstones consistent
  // without introducing reader locks into the topic → reply write order.
  return db.transaction(tx => readHistory(tx, id, viewerId, version, screen, evidence, sessionId), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readHistory(db: Db, id: number, viewerId: string | null, version: string | undefined, screen: boolean, evidence: SessionEvidence, sessionId?: string): Promise<EntryHistory | null> {
  const [row] = await db.select({
    entry: { kind: entries.kind, authorId: entries.authorId, lang: entries.lang, threadId: entries.threadId, hiddenAt: entries.hiddenAt, createdAt: entries.createdAt },
    topic: { authorId: rootTopic.authorId, lang: rootTopic.lang, hiddenAt: rootTopic.hiddenAt },
    openAppeal: screen && viewerId ? hasOpenEntryAppeal(entries.id) : sql<boolean>`false`,
  })
    .from(entries).innerJoin(rootTopic, rootTopicOn()).where(and(eq(entries.id, id), isNull(entries.deletedAt), isNull(rootTopic.deletedAt), publicTopicPlace(rootTopic)));
  if (!row) return null;
  const { entry, topic } = row;
  const owner = entry.authorId === viewerId;
  const hidden = entry.hiddenAt || topic.hiddenAt;
  let canReview = false, operator = false;
  if (hidden && (!screen || !viewerId)) return null;
  if (screen && viewerId && (hidden || (!owner && row.openAppeal))) {
    const [account] = await db.select({ id: user.id, email: user.email }).from(user).where(eq(user.id, viewerId));
    if (!account) return null;
    if (!owner && isolatedReviewCopies()) {
      evidence = await readSessionEvidence(db, viewerId, sessionId);
      if (!evidence) return null;
    }
    const viewer = await getViewer(db, account, evidence);
    if (entry.hiddenAt && !canSeeHidden(viewer, entry) || topic.hiddenAt && !canSeeHidden(viewer, topic)) return null;
    // Access to a hidden topic alone does not grant review of its replies.
    canReview = !owner && canSeeHidden(viewer, entry);
    operator = viewer.scope.operator;
    if (canReview && isolatedReviewCopies() && !await canReadReviewData(db, viewerId, operator, sessionId, "history")) return null;
  }
  const revisions = await db.select({ id: entryRevisions.id,
    editedAt: entryRevisions.editedAt, deletedAt: entryRevisions.deletedAt, protected: protectedRevision,
    reviewCopy: canReview ? hasReviewCopy() : sql<boolean>`false` })
    .from(entryRevisions).where(eq(entryRevisions.entryId, id)).orderBy(asc(entryRevisions.id));
  const versions: HistoryVersion[] = revisions.map((r, i) => ({ id: String(r.id), at: (i ? revisions[i - 1].editedAt : entry.createdAt).toISOString(),
    current: false, deleted: !!r.deletedAt, protected: !r.deletedAt && owner && r.protected, reviewCopy: !!r.deletedAt && r.reviewCopy && r.protected }));
  versions.push({ id: "current", at: (revisions.at(-1)?.editedAt ?? entry.createdAt).toISOString(), current: true, deleted: false, protected: false, reviewCopy: false });
  let selected: EntryHistory["selected"] = null;
  if (version !== undefined) {
    const i = versions.findIndex(v => v.id === version);
    if (i < 0) return null;
    if (versions[i].reviewCopy && viewerId && canReview) {
      const copy = reviewContents(viewerId, operator, { purpose: "history" }, sessionId);
      const [text] = await db.select({
        title: sql<string | null>`${copy}->>'title'`,
        body: sql<string | null>`${copy}->>'body'`,
      }).from(entryRevisions).where(and(eq(entryRevisions.entryId, id), eq(entryRevisions.id, revisions[i].id)));
      if (text && text.body !== null) selected = { ...versions[i], title: text.title, body: text.body, previous: null };
    } else if (!versions[i].deleted) {
      let previous = i - 1;
      while (previous >= 0 && versions[previous].deleted) previous--;
      const [text, previousText] = await Promise.all([
        readVersionText(db, id, revisions[i]?.id),
        previous < 0 ? null : readVersionText(db, id, revisions[previous].id),
      ]);
      selected = { ...versions[i], ...text, previous: previousText };
    }
  }
  const moves = entry.kind === "topic" && villagesEnabled() ? await readMoves(db, id) : [];
  return { id, moves, kind: entry.kind, threadId: entry.threadId ?? id, owner, path: historyPath(entry.kind, id), versions, selected };
}

async function readVersionText(db: Db, entryId: number, revisionId: number | undefined) {
  const [text] = revisionId === undefined
    ? await db.select({ title: entries.title, body: entries.body }).from(entries).where(eq(entries.id, entryId))
    : await db.select({ title: entryRevisions.title, body: entryRevisions.body }).from(entryRevisions)
      .where(and(eq(entryRevisions.entryId, entryId), eq(entryRevisions.id, revisionId)));
  return text;
}

export type DeleteRevisionError = "not_found" | "forbidden";
export async function deleteEntryRevision(db: Db, userId: string, entryId: number, revisionId: number, now = new Date(), expectedKind?: "topic" | "reply"): Promise<{ ok: true } | { ok: false; error: DeleteRevisionError }> {
  return db.transaction(async tx => {
    // Same lock order as edits, fixes and appeal decisions: topic, then reply.
    const [target] = await tx.select({ threadId: entries.threadId }).from(entries).where(eq(entries.id, entryId));
    if (!target) return { ok: false, error: "not_found" } as const;
    if (target.threadId !== null) await tx.select({ id: entries.id }).from(entries).where(eq(entries.id, target.threadId)).for("no key update");
    const [entry] = await tx.select({ kind: entries.kind, authorId: entries.authorId, deletedAt: entries.deletedAt, sourceHash: entries.sourceHash, mentionRevision: entries.mentionRevision }).from(entries).where(eq(entries.id, entryId)).for("no key update");
    if (!entry || entry.deletedAt || expectedKind && entry.kind !== expectedKind) return { ok: false, error: "not_found" } as const;
    if (entry.authorId !== userId) return { ok: false, error: "forbidden" } as const;
    const [revision] = await tx.select({ mentionRevision: entryRevisions.mentionRevision, title: entryRevisions.title, body: entryRevisions.body, protected: protectedRevision }).from(entryRevisions)
      .where(and(eq(entryRevisions.id, revisionId), eq(entryRevisions.entryId, entryId), isNull(entryRevisions.deletedAt))).for("update");
    if (!revision) return { ok: false, error: "not_found" } as const;
    // Language-only corrections advance the source number but create no
    // history row. The previous edit boundary includes erased revisions too.
    const last = revision.mentionRevision;
    const [{ first }] = await tx.select({ first: sql<number>`coalesce(max(${entryRevisions.mentionRevision}), -1) + 1` }).from(entryRevisions)
      .where(and(eq(entryRevisions.entryId, entryId), lt(entryRevisions.mentionRevision, last)));
    const numbered = last < entry.mentionRevision;
    const snapshots = numbered ? await tx.select({ revision: entryMentionSnapshots.revision, hash: entryMentionSnapshots.sourceHash, bindings: entryMentionSnapshots.bindings })
      .from(entryMentionSnapshots).where(and(eq(entryMentionSnapshots.entryId, entryId), between(entryMentionSnapshots.revision, first, last))) : [];
    const snapshot = snapshots.find(row => row.revision === last);
    const hashes = new Set(snapshots.flatMap(row => row.hash ? [row.hash] : []));
    // The upgrade may have retained a pre-correction hash for identical
    // surviving text even when this occurrence has a complete snapshot.
    hashes.add(sourceHash(revision.title, revision.body));
    for (const lang of SOURCE_LANGS) hashes.add(sourceHash(revision.title, revision.body, lang));
    // Older readers see an ordinary deletion. Keep the frozen mention targets
    // with the private text so a reversal cannot redirect reused handles.
    // In isolated mode the withdrawal trigger captures the previous row
    // directly. No private text is ever submitted to the legacy column.
    const isolated = isolatedReviewCopies();
    if (isolated) await tx.execute(sql`set local tomola.review_evidence = 'isolated'`);
    const reviewCopy = revision.protected && !isolated
      ? { title: revision.title, body: revision.body, bindings: snapshot?.bindings ?? [] }
      : null;
    await tx.update(entryRevisions).set({ title: null, body: "", deletedAt: now, reviewCopy }).where(eq(entryRevisions.id, revisionId));
    // The deletion trigger removes every snapshot in this interval and
    // fences delayed legacy writes. A separate A -> B -> A occurrence can
    // still own the same signed bytes or an unnumbered translation.
    if (entry.sourceHash) hashes.delete(entry.sourceHash);
    const survivors = await tx.select({ hash: entryMentionSnapshots.sourceHash }).from(entryMentionSnapshots)
      .where(and(eq(entryMentionSnapshots.entryId, entryId), inArray(entryMentionSnapshots.sourceHash, [...hashes])));
    for (const survivor of survivors) if (survivor.hash) hashes.delete(survivor.hash);
    const [legacy] = await tx.select({ id: entryRevisions.id }).from(entryRevisions)
      .leftJoin(entryMentionSnapshots, and(eq(entryMentionSnapshots.entryId, entryRevisions.entryId), eq(entryMentionSnapshots.revision, entryRevisions.mentionRevision)))
      .where(and(eq(entryRevisions.entryId, entryId), isNull(entryRevisions.deletedAt), isNull(entryMentionSnapshots.sourceHash),
        sql`${entryRevisions.title} is not distinct from ${revision.title}`, eq(entryRevisions.body, revision.body))).limit(1);
    // Without the survivor's historical language, every candidate hash of
    // this exact title and body may still be in use. The last withdrawal
    // generates the same candidates before deleting any shared artifacts.
    if (legacy) hashes.clear();

    const unused = [...hashes];
    await tx.delete(translations).where(and(eq(translations.entryId, entryId), or(
      numbered ? between(translations.mentionRevision, first, last) : undefined,
      and(isNull(translations.mentionRevision), inArray(translations.sourceHash, unused)),
    )));
    await tx.delete(translationRevisions).where(and(eq(translationRevisions.entryId, entryId), or(
      numbered ? between(translationRevisions.mentionRevision, first, last) : undefined,
      and(isNull(translationRevisions.mentionRevision), inArray(translationRevisions.sourceHash, unused)),
    )));
    // A cached legacy translation can contain a link to the erased recipient.
    // Re-render unnumbered translations without reconstructing that link.
    await tx.update(translations).set({ html: null, cardHtml: null, htmlVersion: 0 })
      .where(and(eq(translations.entryId, entryId), isNull(translations.mentionRevision)));
    if (unused.length) {
      await tx.delete(memberSignatures).where(and(eq(memberSignatures.entryId, entryId), inArray(memberSignatures.sourceHash, unused)));
      // Removing the owning job also fences a response arriving after erasure.
      // Recovery markers carry a lifetime allowance across repeated edits.
      await tx.delete(jobs).where(and(
        inArray(jobs.kind, ["check_source_language", "source_language_receipt", "moderation_spam", "translate_title", "translate_entry", "measure_divergence", "embed_entry"]),
        sql`${jobs.payload}->>'entryId' = ${String(entryId)}`, inArray(sql<string>`${jobs.payload}->>'sourceHash'`, unused),
      ));
      // A retry references the report, not its source hash. Preserve the spent
      // retry slot and report lifecycle while discarding any paid text.
      await discardPaidTranslationCalls(tx, and(eq(jobs.kind, "retranslate_after_report"), sql`${jobs.payload}->>'entryId' = ${String(entryId)}`,
        inArray(sql<string>`${jobs.payload}->>'reportId'`, tx.select({ id: sql<string>`${translationReports.id}::text` }).from(translationReports)
          .where(and(eq(translationReports.entryId, entryId), inArray(translationReports.sourceHash, unused)))))!);
    }
    await tx.delete(entryEmbeddings).where(and(eq(entryEmbeddings.entryId, entryId), sql`${entryEmbeddings.sourceHash} is distinct from ${entry.sourceHash}`));
    if (numbered) await eraseRevisionNushiCopies(tx, entryId, first, last, now);
    return { ok: true } as const;
  });
}

export async function revisionCounts(db: Db, ids: number[]): Promise<Map<number, number>> {
  if (!ids.length) return new Map();
  const rows = await db.select({ entryId: entryRevisions.entryId, n: sql<number>`count(*)::int + 1` })
    .from(entryRevisions).where(inArray(entryRevisions.entryId, ids)).groupBy(entryRevisions.entryId);
  return new Map(rows.map(r => [r.entryId, r.n]));
}
