CREATE TABLE "topic_moves" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "topic_moves_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"topic_id" bigint NOT NULL,
	"from_village_id" text NOT NULL,
	"to_village_id" text NOT NULL,
	"moved_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "topic_moves_distinct" CHECK ("topic_moves"."from_village_id" <> "topic_moves"."to_village_id")
);
--> statement-breakpoint
ALTER TABLE "topic_moves" ADD CONSTRAINT "topic_moves_topic_id_entries_id_fk" FOREIGN KEY ("topic_id") REFERENCES "public"."entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_moves" ADD CONSTRAINT "topic_moves_from_village_id_villages_id_fk" FOREIGN KEY ("from_village_id") REFERENCES "public"."villages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_moves" ADD CONSTRAINT "topic_moves_to_village_id_villages_id_fk" FOREIGN KEY ("to_village_id") REFERENCES "public"."villages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "topic_moves_topic_idx" ON "topic_moves" USING btree ("topic_id","id");