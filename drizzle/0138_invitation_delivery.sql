ALTER TABLE "invitations" ADD COLUMN "delivery_status" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "delivery_locale" text;--> statement-breakpoint
-- compat: Older writers omit the nullable column and the check accepts null.
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_delivery_status_check" CHECK ("invitations"."delivery_status" in ('pending', 'unknown', 'sent', 'failed'));--> statement-breakpoint
-- compat: Older writers omit the nullable column and the check accepts null.
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_delivery_locale_check" CHECK ("invitations"."delivery_locale" in ('ja', 'en', 'fr', 'de', 'zh-Hant', 'zh-Hans', 'ko', 'th', 'vi', 'id', 'es'));