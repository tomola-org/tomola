ALTER TABLE "entry_embeddings" ADD COLUMN "mention_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- compat: Older readers still use the model and the old writer can omit the new column.
UPDATE entry_embeddings b SET mention_revision = e.mention_revision FROM entries e
WHERE b.entry_id = e.id AND b.source_hash = e.source_hash AND e.mention_revision <> 0
  -- A vector depends only on the model and the exact title and body bytes.
  -- Reuse one across a return to identical text only after verifying the bytes.
  AND e.source_hash IN (
    encode(sha256(convert_to(coalesce(e.title,''),'UTF8') || decode('00','hex') || convert_to(e.body,'UTF8')),'hex'),
    encode(sha256(convert_to(coalesce(e.title,''),'UTF8') || decode('00','hex') || convert_to(e.body,'UTF8') ||
      decode('00','hex') || convert_to(e.lang,'UTF8')),'hex')
  );
