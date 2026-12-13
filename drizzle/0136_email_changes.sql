CREATE TABLE "email_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"previous_email_hash" text,
	"changed_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"operator_id" text,
	"reason" text,
	"identity_verification" text
);
--> statement-breakpoint
ALTER TABLE "email_changes" ADD CONSTRAINT "email_changes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_changes" ADD CONSTRAINT "email_changes_operator_id_user_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_changes_member_time_idx" ON "email_changes" USING btree ("user_id","changed_at");--> statement-breakpoint
CREATE INDEX "email_changes_previous_hash_idx" ON "email_changes" USING btree ("previous_email_hash");--> statement-breakpoint
CREATE INDEX "email_changes_expiry_idx" ON "email_changes" USING btree ("expires_at") WHERE "email_changes"."previous_email_hash" is not null;