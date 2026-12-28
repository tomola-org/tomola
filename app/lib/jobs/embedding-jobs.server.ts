import { and, eq } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { EMBEDDING_DIM, entries, entryEmbeddings } from "~/lib/db/schema";
import { currentEmbedding, embeddingInput } from "~/lib/embeddings.server";
import { embed, jobLlmOptions, resolveEmbeddingEngine, type LlmOptions } from "~/lib/llm/index.server";
import { LlmError } from "~/lib/llm/errors.server";
import { rootTopic, rootTopicOn, visibleWithTopic } from "../visibility.server";
import { defineJobHandlers, type JobContext, type TypedJobHandler } from "./queue.server";

// embed_entry embeds the current source revision of an undeleted, unhidden entry and saves entry_embeddings.
// - Do nothing if this model's current-revision row already exists, covering retries/backfill overlaps.
// - On stopped budget, throw BudgetPausedError (DeferJob); keep queued without failure until budget recovers.
// - Save after locking the root and entry with FOR SHARE and rechecking the source revision and visibility.
//   Edits/deletion/hiding during embedding cannot leave embeddings of stale or undisplayable content.

export type EmbeddingJobDeps = { llm?: LlmOptions };

export function createEmbeddingHandlers(deps: EmbeddingJobDeps = {}) {
  const llm = (ctx: JobContext): LlmOptions => jobLlmOptions(ctx, deps.llm);

  const embedEntry: TypedJobHandler<"embed_entry"> = async (job, ctx) => {
    const { db } = ctx;
    const p = job.payload;
    const options = llm(ctx);
    const engine = options.embeddingEngine ?? resolveEmbeddingEngine(options.env);
    const visibleSource = and(eq(entries.id, p.entryId), eq(entries.sourceHash, p.sourceHash), visibleWithTopic());
    const [entry] = await db
      .select({ id: entries.id, title: entries.title, body: entries.body, threadId: entries.threadId, revision: entries.mentionRevision, existing: entryEmbeddings.entryId })
      .from(entries)
      .innerJoin(rootTopic, rootTopicOn())
      .leftJoin(entryEmbeddings, and(eq(entryEmbeddings.entryId, entries.id), currentEmbedding(engine.model)))
      .where(visibleSource);
    if (!entry || entry.existing !== null) return;
    const out = await embed(db, { ...embeddingInput(entry), task: "document" }, { ...options, embeddingEngine: engine });
    if (out.vector.length !== EMBEDDING_DIM || out.model !== engine.model) throw new LlmError("invalid_output", `embedding has ${out.vector.length} values (expected ${EMBEDDING_DIM})`);
    await db.transaction(async (tx) => {
      if (entry.threadId !== null) {
        await tx.select({ id: entries.id }).from(entries).where(eq(entries.id, entry.threadId)).for("share");
      }
      const [current] = await tx.select({ id: entries.id }).from(entries).innerJoin(rootTopic, rootTopicOn())
        .where(and(visibleSource, eq(entries.mentionRevision, entry.revision))).for("share", { of: entries });
      if (!current) return;
      const values = { model: out.model, dim: EMBEDDING_DIM, embedding: out.vector, sourceHash: p.sourceHash, mentionRevision: entry.revision, createdAt: ctx.now };
      await tx
        .insert(entryEmbeddings)
        .values({ entryId: entry.id, ...values })
        .onConflictDoUpdate({ target: [entryEmbeddings.entryId, entryEmbeddings.model], set: values });
    });
  };

  return defineJobHandlers({ embed_entry: embedEntry });
}
