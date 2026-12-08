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
ALTER TABLE "draft_translations" ADD CONSTRAINT "draft_translations_draft_id_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TABLE "draft_translation_reports" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "draft_translation_reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"draft_id" bigint NOT NULL,
	"lang" text NOT NULL,
	"field" text NOT NULL,
	"source_hash" text NOT NULL,
	"terms_hash" text NOT NULL,
	"generation" bigint NOT NULL,
	"state" text NOT NULL,
	"failed" boolean NOT NULL,
	"excerpt" text NOT NULL,
	"note" text NOT NULL,
	"retry_job_id" bigint,
	"retry_used_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"previous" jsonb,
	CONSTRAINT "draft_translation_reports_lang_check" CHECK ("draft_translation_reports"."lang" in ('ja', 'en', 'fr', 'de', 'zh-Hant', 'zh-Hans', 'ko', 'th', 'vi', 'id', 'es')),
	CONSTRAINT "draft_translation_reports_field_check" CHECK ("draft_translation_reports"."field" in ('title', 'body')),
	CONSTRAINT "draft_translation_reports_state_check" CHECK ("draft_translation_reports"."state" in ('pending', 'open', 'resolved', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "draft_translation_retry_uses" (
	"report_id" bigint PRIMARY KEY NOT NULL,
	"reporter_id" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "draft_translation_reports" ADD CONSTRAINT "draft_translation_reports_draft_id_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_translation_retry_uses" ADD CONSTRAINT "draft_translation_retry_uses_reporter_id_user_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "draft_translation_reports_fingerprint_idx" ON "draft_translation_reports" USING btree ("draft_id","lang","field","source_hash","terms_hash");--> statement-breakpoint
CREATE INDEX "draft_translation_retry_uses_created_idx" ON "draft_translation_retry_uses" USING btree ("created_at");
