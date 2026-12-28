import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { enabledLangs } from "./enabled-langs.server";
import type { Db, Tx } from "./db/client.server";
import { entries, entryRevisions, profiles, roles, session, user } from "./db/schema";
import { countRetentionRows, drainRetentionBatches, type RetentionResults } from "./retention-batch.server";
import { operatorEmails } from "./operators.server";
import { RETENTION, RETENTION_BATCH_SIZE } from "./retention";
import { rootTopic, rootTopicOn } from "./visibility.server";

// Set only after all writers, the dedicated reviewer and the cleanup process
// support the isolated store. Permission errors must never trigger a fallback.
export function isolatedReviewCopies() {
  return process.env.TOMOLA_REVIEW_EVIDENCE === "isolated";
}

export function hasReviewCopy() {
  return isolatedReviewCopies()
    ? sql<boolean>`evidence.has_copy(${entryRevisions.id})`
    : sql<boolean>`${entryRevisions.reviewCopy} is not null`;
}

// The authenticated session id is resolved from the signed browser cookie in
// this process. A fresh login in another session must never authorize a read.
function liveReviewSession(actor: string, operator: boolean, sessionId: string | undefined, purpose: "history" | "queue" | "reverse") {
  if (!sessionId) return sql<boolean>`false`;
  const permission = operator
    ? sql`${inArray(sql`lower(trim(${user.email}))`, [...operatorEmails()])}
        and exists (select 1 from ${roles} where ${roles.userId} = ${session.userId} and ${roles.role} = 'operator')
        and ${session.reauthenticationMethod} in ('passkey', 'google')
        and ${session.reauthenticatedAt} between statement_timestamp() - interval '24 hours' and statement_timestamp()`
    : purpose === "reverse" ? sql`${session.createdAt} > statement_timestamp() - interval '24 hours'` : sql`true`;
  return sql<boolean>`exists (select 1 from ${session}
    join ${user} on ${user.id} = ${session.userId}
    join ${profiles} on ${profiles.userId} = ${session.userId}
    where ${session.id} = ${sessionId} and ${session.userId} = ${actor}
      and ${session.expiresAt} > statement_timestamp()
      and ${session.createdAt} > statement_timestamp() - ${RETENTION.sessionAbsoluteDays} * interval '24 hours'
      and (${profiles.suspendedUntil} is null or ${profiles.suspendedUntil} <= statement_timestamp())
      and ${permission})`;
}

export async function canReadReviewData(db: Db, actor: string, operator: boolean, sessionId: string | undefined, purpose: "history" | "queue" | "reverse") {
  const [row] = await db.select({ id: profiles.userId }).from(profiles)
    .where(and(eq(profiles.userId, actor), liveReviewSession(actor, operator, sessionId, purpose)));
  return !!row;
}

export function reviewContents(actor: string, operator: boolean, request:
    { purpose: "history" | "queue" } | { purpose: "reverse"; appealId: number }, sessionId?: string) {
  if (!isolatedReviewCopies()) return sql`${entryRevisions.reviewCopy}`;
  const appeal = request.purpose === "reverse" ? request.appealId : null;
  return sql`case when ${liveReviewSession(actor, operator, sessionId, request.purpose)}
    then evidence.read_copy(${entryRevisions.id}, ${actor}, ${request.purpose}, ${appeal}, ${operator}, ${JSON.stringify(enabledLangs())}::jsonb) end`;
}

// Only the dedicated maintenance connection may remove a private copy.
// The function checks the hold and the current custody after locking.
export async function pruneIsolatedCopies(tx: Tx, ids: number[], finalCleanup: boolean): Promise<number> {
  if (!ids.length) return 0;
  const rows = await tx.select({ removed: sql<boolean>`evidence.prune_copy(${entryRevisions.id}, ${finalCleanup})` })
    .from(entryRevisions).where(inArray(entryRevisions.id, ids));
  return rows.filter(row => row.removed).length;
}

export function hasOpenEntryAppeal(entryId: SQLWrapper) {
  return sql<boolean>`exists (select 1 from moderation_actions action join appeals appeal on appeal.action_id = action.id
    where action.target_entry_id = ${entryId} and appeal.status = 'open')`;
}

// Of the actions that reference a revision, only a correction can be appealed.
// Its reversal will never have an appeal of its own.
export const protectedRevision = sql<boolean>`exists (select 1 from moderation_actions action
  where action.revision_id = entry_revisions.id and action.action = 'fix_entry' and (
    not exists (select 1 from appeals appeal where appeal.action_id = action.id and appeal.status <> 'open')
    or exists (select 1 from appeals appeal where appeal.action_id = action.id and appeal.status = 'open')
  )) or exists (select 1 from entries evidence
    left join entries topic on topic.id = evidence.thread_id
    where evidence.id = entry_revisions.entry_id and (
      evidence.hidden_at is not null or topic.hidden_at is not null
      or ${hasOpenEntryAppeal(sql`evidence.id`)}
    ))`;

// Lock the source and root as well as the revision, then recheck protection
// in a fresh statement. A concurrent hide or appeal may have committed while
// the first statement was finding candidates.
export function pruneReviewCopies(db: Db, results?: RetentionResults) {
  const eligible = and(hasReviewCopy(), sql`not (${protectedRevision})`)!;
  return drainRetentionBatches(db, "revision_review_copies", async tx => {
    const rows = await tx.select({ id: entryRevisions.id }).from(entryRevisions)
      .innerJoin(entries, eq(entries.id, entryRevisions.entryId))
      .innerJoin(rootTopic, rootTopicOn())
      .where(eligible).limit(RETENTION_BATCH_SIZE).for("no key update", { skipLocked: true });
    if (!rows.length) return 0;
    if (isolatedReviewCopies()) return pruneIsolatedCopies(tx, rows.map(row => row.id), false);
    const erased = await tx.update(entryRevisions).set({ reviewCopy: null })
      .where(and(inArray(entryRevisions.id, rows.map(row => row.id)), eligible))
      .returning({ id: entryRevisions.id });
    return erased.length;
  }, () => countRetentionRows(db, entryRevisions, eligible), results);
}
