-- Add the column first so existing rows keep an unknown local publication time.
ALTER TABLE "entries" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
-- compat: Old writers omit the column and receive a local timestamp independent of any imported date.
ALTER TABLE "entries" ALTER COLUMN "published_at" SET DEFAULT statement_timestamp();
