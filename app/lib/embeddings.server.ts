import { and, eq, isNotNull, ne, not, notExists, sql } from "drizzle-orm";
import type { JobPayload } from "./jobs/definitions.server";
import type { Db, Tx } from "~/lib/db/client.server";
import { EMBEDDING_DIM, entries, entryEmbeddings, jobs } from "~/lib/db/schema";
import { enqueue } from "~/lib/jobs/queue.server";
import { currentEmbeddingModel } from "./llm/config.server";
import { sourceHash } from "./source-hash.server";
import { rootTopic, rootTopicOn, visibleWithTopic } from "./visibility.server";

// Small DB helpers for entry embeddings (semantic search and observation diversity metrics). Used by posting/editing (entries.server.ts), unhide/restoration (moderation, appeals),
// deletion cleanup (purgeEntryDerivatives in translations.server.ts), jobs (jobs/embedding-jobs.server.ts), and the backfill script.
// embed_entry ({ entryId, sourceHash }; dedupe: embed:<entry id>:<source revision>) embeds source title/body and stores the model's row in entry_embeddings.
// Do not embed deleted/hidden entries. Remove rows when hidden; rebuild with the same job on unhide/restoration.

export const EMBED_JOB = "embed_entry";
// Allow long waits for budget stops and failures, as with translation: double delays starting at 30 seconds, capped at one hour; ten attempts span roughly three hours. Budget stops do not count as attempts.
export const EMBED_MAX_ATTEMPTS = 10;

export type EmbedJobPayload = JobPayload<typeof EMBED_JOB>;

export function embedDedupeKey(p: EmbedJobPayload): string {
  return `embed:${p.entryId}:${p.sourceHash}`;
}

// Queue embeddings without duplicating unfinished jobs for the same source revision. May be called within tx, which is assignable to Db.
export async function enqueueEmbedding(db: Db, entry: { id: number; sourceHash: string }): Promise<boolean> {
  const payload: EmbedJobPayload = { entryId: entry.id, sourceHash: entry.sourceHash };
  // An edit A → B → A may arrive while the first A is still running. Its save
  // must fail the revision check, but the last A still needs a job.
  const res = await enqueue(db, EMBED_JOB, payload, { dedupeKey: embedDedupeKey(payload), maxAttempts: EMBED_MAX_ATTEMPTS, rescheduleRunning: true });
  return res.created;
}

// Delete entry embeddings on edit, deletion or hiding.
export async function purgeEmbeddings(db: Db, entryId: number): Promise<void> {
  await db.delete(entryEmbeddings).where(eq(entryEmbeddings.entryId, entryId));
}

// Cancel queued embed_entry jobs whose source is being replaced or deleted.
export async function cancelEmbeddingJobs(db: Db, entryId: number): Promise<number> {
  const rows = await db
    .delete(jobs)
    .where(and(eq(jobs.kind, EMBED_JOB), eq(jobs.status, "queued"), sql`${jobs.payload}->>'entryId' = ${String(entryId)}`))
    .returning({ id: jobs.id });
  return rows.length;
}

// Embedding text: title/body for topics, body for replies. Also pass the title separately to the model as the document title.
export function embeddingInput(entry: { title: string | null; body: string }): { text: string; title?: string } {
  return { text: entry.body, ...(entry.title ? { title: entry.title } : {}) };
}

// Use the same revision checks for search, diversity and backfill.
export function currentEmbedding(model: string) {
  return and(
    eq(entryEmbeddings.model, model),
    eq(entryEmbeddings.sourceHash, entries.sourceHash),
    eq(entryEmbeddings.mentionRevision, entries.mentionRevision),
  )!;
}

// A language-only correction changes no input to embeddingInput. A verified
// hash of the locked title, body and language identifies the previous input.
// Unrecognized source formats and other models must not be promoted.
export async function carryLanguageEmbedding(tx: Tx, before: Pick<typeof entries.$inferSelect, "id" | "title" | "body" | "lang" | "sourceHash" | "mentionRevision">, hash: string, revision: number) {
  const model = currentEmbeddingModel();
  const valid = model && before.sourceHash === sourceHash(before.title, before.body, before.lang)
    ? and(eq(entryEmbeddings.model, model), eq(entryEmbeddings.dim, EMBEDDING_DIM),
      eq(entryEmbeddings.sourceHash, before.sourceHash), eq(entryEmbeddings.mentionRevision, before.mentionRevision))
    : undefined;
  await cancelEmbeddingJobs(tx, before.id);
  await tx.delete(entryEmbeddings).where(and(eq(entryEmbeddings.entryId, before.id), valid && not(valid)));
  if (valid) {
    const carried = await tx.update(entryEmbeddings).set({ sourceHash: hash, mentionRevision: revision })
      .where(and(eq(entryEmbeddings.entryId, before.id), valid)).returning({ id: entryEmbeddings.entryId });
    if (carried.length) return;
  }
  await enqueueEmbedding(tx, { id: before.id, sourceHash: hash });
}

// Queue only readable entries missing a current embedding, optionally scoped
// to replies skipped while a topic was unavailable.
async function queueMissing(db: Db, model: string, threadId?: number) {
  const missing = await db
    .select({ id: entries.id, sourceHash: entries.sourceHash })
    .from(entries)
    .innerJoin(rootTopic, rootTopicOn())
    .where(and(
      visibleWithTopic(), isNotNull(entries.sourceHash),
      threadId === undefined ? undefined : eq(entries.threadId, threadId),
      notExists(db.select({ one: sql`1` }).from(entryEmbeddings)
        .where(and(eq(entryEmbeddings.entryId, entries.id), currentEmbedding(model)))),
    ))
    .orderBy(entries.id);
  let queued = 0;
  for (const row of missing) {
    if (row.sourceHash !== null && (await enqueueEmbedding(db, { id: row.id, sourceHash: row.sourceHash }))) queued++;
  }
  return queued;
}

export async function enqueueRestoredEmbeddings(db: Db, entry: { id: number; sourceHash: string; kind: string }) {
  await enqueueEmbedding(db, entry);
  if (entry.kind === "topic") {
    const model = currentEmbeddingModel();
    if (model) await queueMissing(db, model, entry.id);
  }
}

export async function requeueEmbeddings(db: Db, model: string): Promise<{ entries: number; queued: number }> {
  const queued = await queueMissing(db, model);
  const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(entries)
    .innerJoin(rootTopic, rootTopicOn()).where(visibleWithTopic());
  return { entries: Number(total), queued };
}

// Delete rows for other models after a model change. Search and observations use only the current model, so retained rows are unused. Keep them only if reverting
// the model is possible. Return the deleted count. Called by pnpm embeddings:backfill --prune-other-models.
export async function pruneOtherModels(db: Db, model: string): Promise<number> {
  const rows = await db.delete(entryEmbeddings).where(ne(entryEmbeddings.model, model)).returning({ entryId: entryEmbeddings.entryId });
  return rows.length;
}
