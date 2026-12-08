CREATE TABLE "draft_translations" (
	"draft_id" bigint NOT NULL,
	"lang" text NOT NULL,
	"field" text NOT NULL,
	"generation" bigint NOT NULL,
	"source_hash" text NOT NULL,
	"terms_hash" text NOT NULL,
	"response_to" bigint,
	"text" text NOT NULL,
	"engine" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"glossary_version" text,
	"flags" text[] NOT NULL,
	"fallback" boolean NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "draft_translations_draft_id_lang_field_pk" PRIMARY KEY("draft_id","lang","field"),
	CONSTRAINT "draft_translations_lang_check" CHECK ("draft_translations"."lang" in ('ja', 'en', 'fr', 'de', 'zh-Hant', 'zh-Hans', 'ko', 'th', 'vi', 'id', 'es')),
	CONSTRAINT "draft_translations_field_check" CHECK ("draft_translations"."field" in ('title', 'body'))
);
--> statement-breakpoint
ALTER TABLE "drafts" ADD COLUMN "translation_terms" jsonb;--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "translation_terms" jsonb;--> statement-breakpoint
ALTER TABLE "draft_translations" ADD CONSTRAINT "draft_translations_draft_id_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."drafts"("id") ON DELETE cascade ON UPDATE no action;