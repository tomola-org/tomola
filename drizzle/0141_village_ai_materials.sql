CREATE TABLE "village_ai_material_reports" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "village_ai_material_reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"village_id" text NOT NULL,
	"version" integer NOT NULL,
	"reporter_id" text,
	"reason" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"handled_by" text,
	"handled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "village_ai_material_reports_reason_check" CHECK ("village_ai_material_reports"."reason" in ('spam', 'harassment', 'infohazard', 'other')),
	CONSTRAINT "village_ai_material_reports_status_check" CHECK ("village_ai_material_reports"."status" in ('open', 'resolved', 'dismissed'))
);
--> statement-breakpoint
CREATE TABLE "village_ai_material_versions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "village_ai_material_versions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"village_id" text NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"actor_id" text,
	"event" text DEFAULT 'edit' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"instruction_warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "village_ai_material_versions_unique" UNIQUE("village_id","version"),
	CONSTRAINT "village_ai_material_versions_event_check" CHECK ("village_ai_material_versions"."event" in ('edit', 'hide', 'unhide'))
);
--> statement-breakpoint
CREATE TABLE "village_ai_materials" (
	"instance_id" text DEFAULT gen_random_uuid()::text NOT NULL,
	"village_id" text PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"lang" text DEFAULT 'en' NOT NULL,
	"lang_code" text,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"hidden_at" timestamp with time zone,
	"operator_hidden" boolean DEFAULT false NOT NULL,
	CONSTRAINT "village_ai_materials_lang_check" CHECK ("village_ai_materials"."lang" in ('ja', 'en', 'fr', 'de', 'zh-Hant', 'zh-Hans', 'ko', 'th', 'vi', 'id', 'es', 'other')),
	CONSTRAINT "village_ai_materials_lang_code_check" CHECK ("village_ai_materials"."lang_code" is null or ("village_ai_materials"."lang" = 'other' and "village_ai_materials"."lang_code" ~ '^[a-z]{2,3}$')),
	CONSTRAINT "village_ai_materials_version_check" CHECK ("village_ai_materials"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "villages" ADD COLUMN "nushi_cross_village" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "village_ai_material_reports" ADD CONSTRAINT "village_ai_material_reports_village_id_villages_id_fk" FOREIGN KEY ("village_id") REFERENCES "public"."villages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "village_ai_material_reports" ADD CONSTRAINT "village_ai_material_reports_reporter_id_user_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "village_ai_material_reports" ADD CONSTRAINT "village_ai_material_reports_handled_by_user_id_fk" FOREIGN KEY ("handled_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "village_ai_material_versions" ADD CONSTRAINT "village_ai_material_versions_village_id_village_ai_materials_village_id_fk" FOREIGN KEY ("village_id") REFERENCES "public"."village_ai_materials"("village_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "village_ai_material_versions" ADD CONSTRAINT "village_ai_material_versions_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "village_ai_materials" ADD CONSTRAINT "village_ai_materials_village_id_villages_id_fk" FOREIGN KEY ("village_id") REFERENCES "public"."villages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "village_ai_material_reports_open_unique" ON "village_ai_material_reports" USING btree ("village_id","reporter_id") WHERE "village_ai_material_reports"."status" = 'open' AND "village_ai_material_reports"."reporter_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "village_ai_material_reports_status_idx" ON "village_ai_material_reports" USING btree ("status","created_at");