CREATE TABLE "media_upload_tickets" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"auth_kind" text NOT NULL,
	"consent_id" text,
	"client_id" text,
	"access_token_digest" text,
	"line_id" text,
	"token_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "media_upload_tickets_issuer_check" CHECK ((
    "media_upload_tickets"."auth_kind" = 'oauth' and "media_upload_tickets"."consent_id" is not null and "media_upload_tickets"."client_id" is not null
    and "media_upload_tickets"."access_token_digest" is not null and "media_upload_tickets"."token_id" is null
  ) or (
    "media_upload_tickets"."auth_kind" = 'token' and "media_upload_tickets"."token_id" is not null and "media_upload_tickets"."consent_id" is null and "media_upload_tickets"."client_id" is null
    and "media_upload_tickets"."access_token_digest" is null and "media_upload_tickets"."line_id" is null
  )),
	CONSTRAINT "media_upload_tickets_expiry_check" CHECK ("media_upload_tickets"."expires_at" > "media_upload_tickets"."created_at")
);
--> statement-breakpoint
ALTER TABLE "media_upload_tickets" ADD CONSTRAINT "media_upload_tickets_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_upload_tickets" ADD CONSTRAINT "media_upload_tickets_token_id_api_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."api_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_upload_tickets_pending_idx" ON "media_upload_tickets" USING btree ("user_id","expires_at") WHERE "media_upload_tickets"."consumed_at" is null;--> statement-breakpoint
CREATE INDEX "media_upload_tickets_expires_idx" ON "media_upload_tickets" USING btree ("expires_at");