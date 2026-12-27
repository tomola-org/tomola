ALTER TABLE "drafts" ADD COLUMN "as_introduction" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "as_introduction" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- The current selection is the only record available for earlier introductions.
-- compat: The previous release ignores the new flag and can still insert rows using its default.
UPDATE "entries" AS e SET "as_introduction" = true
FROM "profiles" AS p
WHERE e.id = p.intro_entry_id AND e.author_id = p.user_id;
