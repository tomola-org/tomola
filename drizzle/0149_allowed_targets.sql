CREATE SCHEMA catalog;
--> statement-breakpoint
REVOKE ALL ON SCHEMA catalog FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE "catalog"."action_targets" (
	"action" text NOT NULL,
	"kind" text NOT NULL,
	CONSTRAINT "action_targets_action_kind_pk" PRIMARY KEY("action","kind")
);
--> statement-breakpoint
CREATE TABLE "catalog"."interface_languages" (
	"tag" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog"."language_areas" (
	"area" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog"."language_tags" (
	"tag" text PRIMARY KEY NOT NULL,
	CONSTRAINT "language_tag_is_concrete" CHECK ("catalog"."language_tags"."tag" <> 'other')
);
--> statement-breakpoint
CREATE TABLE "catalog"."moderator_languages" (
	"tag" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog"."source_languages" (
	"tag" text PRIMARY KEY NOT NULL,
	"language_tag" text,
	CONSTRAINT "source_tag_matches" CHECK ("catalog"."source_languages"."language_tag" is not distinct from nullif("catalog"."source_languages"."tag", 'other'))
);
--> statement-breakpoint
CREATE TABLE "catalog"."translation_languages" (
	"tag" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
INSERT INTO catalog.language_tags (tag) VALUES
  ('ja'),
  ('en'),
  ('fr'),
  ('de'),
  ('zh-Hant'),
  ('zh-Hans'),
  ('ko'),
  ('th'),
  ('vi'),
  ('id'),
  ('es')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO catalog.interface_languages (tag) VALUES
  ('ja'),
  ('en'),
  ('fr'),
  ('de'),
  ('zh-Hant'),
  ('zh-Hans'),
  ('ko'),
  ('th'),
  ('vi'),
  ('id'),
  ('es')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO catalog.translation_languages (tag) VALUES
  ('ja'),
  ('en'),
  ('fr'),
  ('de'),
  ('zh-Hant'),
  ('zh-Hans'),
  ('ko'),
  ('th'),
  ('vi'),
  ('id'),
  ('es')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO catalog.moderator_languages (tag) VALUES
  ('ja'),
  ('en'),
  ('fr'),
  ('de'),
  ('zh-Hant'),
  ('zh-Hans'),
  ('ko'),
  ('th'),
  ('vi'),
  ('id'),
  ('es')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO catalog.language_areas (area) VALUES
  ('ja'),
  ('en'),
  ('fr'),
  ('de'),
  ('zh-Hant'),
  ('zh-Hans'),
  ('ko'),
  ('th'),
  ('vi'),
  ('id'),
  ('es'),
  ('other')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO catalog.source_languages (tag, language_tag) VALUES
  ('ja', 'ja'),
  ('en', 'en'),
  ('fr', 'fr'),
  ('de', 'de'),
  ('zh-Hant', 'zh-Hant'),
  ('zh-Hans', 'zh-Hans'),
  ('ko', 'ko'),
  ('th', 'th'),
  ('vi', 'vi'),
  ('id', 'id'),
  ('es', 'es'),
  ('other', NULL)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO catalog.action_targets (action, kind) VALUES
  ('hide', 'entry'),
  ('unhide', 'entry'),
  ('delete', 'entry'),
  ('restore', 'entry'),
  ('dismiss_report', 'entry'),
  ('fix_entry', 'entry'),
  ('unfix_entry', 'entry'),
  ('suspend', 'member'),
  ('unsuspend', 'member'),
  ('exclude_reactions', 'member'),
  ('include_reactions', 'member'),
  ('clear_display_name', 'member'),
  ('restore_display_name', 'member'),
  ('dismiss_display_name_report', 'member'),
  ('clear_avatar', 'member'),
  ('restore_avatar', 'member'),
  ('dismiss_avatar_report', 'member'),
  ('fix_village', 'village'),
  ('end_village', 'village'),
  ('unfix_village', 'village'),
  ('reopen_village', 'village'),
  ('dismiss_village_report', 'village'),
  ('clear_village_icon', 'village'),
  ('restore_village_icon', 'village'),
  ('clear_nushi_voice', 'village'),
  ('hide_chat', 'chat'),
  ('unhide_chat', 'chat'),
  ('dismiss_chat_report', 'chat'),
  ('delete_media', 'media'),
  ('hide', 'nushi')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM moderation_actions WHERE num_nonnulls(target_entry_id, target_user_id,
    target_village_id, target_chat_message_id, target_media_id, target_nushi_answer_id) <> 1) THEN
    RAISE EXCEPTION 'Classify ambiguous historical moderation targets before migration';
  END IF;
END $$;
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "chat_message_translations" DROP CONSTRAINT "chat_message_translations_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_messages_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "chat_report_snapshots" DROP CONSTRAINT "chat_report_snapshots_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "chat_translation_reports" DROP CONSTRAINT "chat_translation_reports_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "chat_translation_reports" DROP CONSTRAINT "chat_translation_reports_source_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "draft_translation_reports" DROP CONSTRAINT "draft_translation_reports_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "draft_translations" DROP CONSTRAINT "draft_translations_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "entries" DROP CONSTRAINT "entries_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "entries" DROP CONSTRAINT "entries_author_area_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "figure_translations" DROP CONSTRAINT "figure_translations_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "invitation_note_translations" DROP CONSTRAINT "invitation_note_translations_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "invitations" DROP CONSTRAINT "invitations_delivery_locale_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "invitations" DROP CONSTRAINT "invitations_note_lang_check";
--> statement-breakpoint
-- compat: Existing actions already have one typed target and their action/target pairs are seeded above.
ALTER TABLE "moderation_actions" DROP CONSTRAINT "moderation_actions_action_check";
--> statement-breakpoint
-- compat: Existing actions already have one typed target and their action/target pairs are seeded above.
ALTER TABLE "moderation_actions" DROP CONSTRAINT "moderation_actions_target_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "profiles" DROP CONSTRAINT "profiles_home_area_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "reading_counts" DROP CONSTRAINT "reading_counts_source_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "reading_counts" DROP CONSTRAINT "reading_counts_read_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "reports" DROP CONSTRAINT "reports_chat_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "roles" DROP CONSTRAINT "roles_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "stance_changes" DROP CONSTRAINT "stance_changes_trigger_area_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "stance_changes" DROP CONSTRAINT "stance_changes_area_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "stances" DROP CONSTRAINT "stances_area_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "translations" DROP CONSTRAINT "translations_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "village_ai_materials" DROP CONSTRAINT "village_ai_materials_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "village_translations" DROP CONSTRAINT "village_translations_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "villages" DROP CONSTRAINT "villages_language_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "villages" DROP CONSTRAINT "villages_source_lang_check";
--> statement-breakpoint
-- compat: All previous codes and cross-column restrictions remain valid under the replacement constraints.
ALTER TABLE "votes" DROP CONSTRAINT "votes_voter_area_check";
--> statement-breakpoint
-- compat: Existing actions already have one typed target and their action/target pairs are seeded above.
ALTER TABLE "moderation_actions" ADD COLUMN "target_kind" text GENERATED ALWAYS AS (case
      when target_entry_id is not null then 'entry'
      when target_user_id is not null then 'member'
      when target_village_id is not null then 'village'
      when target_chat_message_id is not null then 'chat'
      when target_media_id is not null then 'media'
      when target_nushi_answer_id is not null then 'nushi'
    end) STORED;
--> statement-breakpoint
-- compat: The new vocabulary is not used by previous releases.
ALTER TABLE "catalog"."interface_languages" ADD CONSTRAINT "interface_languages_tag_language_tags_tag_fk" FOREIGN KEY ("tag") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The new vocabulary is not used by previous releases.
ALTER TABLE "catalog"."moderator_languages" ADD CONSTRAINT "moderator_languages_tag_language_tags_tag_fk" FOREIGN KEY ("tag") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The new vocabulary is not used by previous releases.
ALTER TABLE "catalog"."source_languages" ADD CONSTRAINT "source_languages_language_tag_language_tags_tag_fk" FOREIGN KEY ("language_tag") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The new vocabulary is not used by previous releases.
ALTER TABLE "catalog"."translation_languages" ADD CONSTRAINT "translation_languages_tag_language_tags_tag_fk" FOREIGN KEY ("tag") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "chat_message_translations" ADD CONSTRAINT "chat_message_translations_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "chat_report_snapshots" ADD CONSTRAINT "chat_report_snapshots_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "chat_translation_reports" ADD CONSTRAINT "chat_translation_reports_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "chat_translation_reports" ADD CONSTRAINT "chat_translation_reports_source_lang_fk" FOREIGN KEY ("source_lang") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "draft_translation_reports" ADD CONSTRAINT "draft_translation_reports_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "draft_translations" ADD CONSTRAINT "draft_translations_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "entries" ADD CONSTRAINT "entries_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."source_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "entries" ADD CONSTRAINT "entries_author_area_fk" FOREIGN KEY ("author_area") REFERENCES "catalog"."language_areas"("area") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "figure_translations" ADD CONSTRAINT "figure_translations_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "invitation_note_translations" ADD CONSTRAINT "invitation_note_translations_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_delivery_locale_fk" FOREIGN KEY ("delivery_locale") REFERENCES "catalog"."interface_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_note_lang_fk" FOREIGN KEY ("note_lang") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: Existing actions already have one typed target and their action/target pairs are seeded above.
ALTER TABLE "moderation_actions" ADD CONSTRAINT "moderation_actions_allowed_fk" FOREIGN KEY ("action","target_kind") REFERENCES "catalog"."action_targets"("action","kind") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_home_area_fk" FOREIGN KEY ("home_area") REFERENCES "catalog"."language_areas"("area") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "reading_counts" ADD CONSTRAINT "reading_counts_source_lang_fk" FOREIGN KEY ("source_lang") REFERENCES "catalog"."source_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "reading_counts" ADD CONSTRAINT "reading_counts_read_lang_fk" FOREIGN KEY ("read_lang") REFERENCES "catalog"."source_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "reports" ADD CONSTRAINT "reports_chat_lang_fk" FOREIGN KEY ("chat_lang") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "roles" ADD CONSTRAINT "roles_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."moderator_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "stance_changes" ADD CONSTRAINT "stance_changes_trigger_area_fk" FOREIGN KEY ("trigger_area") REFERENCES "catalog"."language_areas"("area") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "stance_changes" ADD CONSTRAINT "stance_changes_area_fk" FOREIGN KEY ("area") REFERENCES "catalog"."language_areas"("area") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "stances" ADD CONSTRAINT "stances_area_fk" FOREIGN KEY ("area") REFERENCES "catalog"."language_areas"("area") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "translations" ADD CONSTRAINT "translations_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "village_ai_materials" ADD CONSTRAINT "village_ai_materials_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."source_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "village_translations" ADD CONSTRAINT "village_translations_lang_fk" FOREIGN KEY ("lang") REFERENCES "catalog"."translation_languages"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "villages" ADD CONSTRAINT "villages_language_fk" FOREIGN KEY ("language") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "villages" ADD CONSTRAINT "villages_source_lang_fk" FOREIGN KEY ("source_lang") REFERENCES "catalog"."language_tags"("tag") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "votes" ADD CONSTRAINT "votes_voter_area_fk" FOREIGN KEY ("voter_area") REFERENCES "catalog"."language_areas"("area") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: Existing actions already have one typed target and their action/target pairs are seeded above.
ALTER TABLE "moderation_actions" ADD CONSTRAINT "moderation_actions_target_check" CHECK (num_nonnulls("moderation_actions"."target_entry_id", "moderation_actions"."target_user_id", "moderation_actions"."target_village_id", "moderation_actions"."target_chat_message_id", "moderation_actions"."target_media_id", "moderation_actions"."target_nushi_answer_id") = 1);
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "reports" ADD CONSTRAINT "reports_chat_lang_check" CHECK (("reports"."chat_message_id" IS NULL AND "reports"."chat_lang" IS NULL AND "reports"."chat_author_id" IS NULL) OR ("reports"."chat_message_id" IS NOT NULL AND "reports"."chat_lang" IS NOT NULL));
--> statement-breakpoint
-- compat: The catalog already contains every code supported by the previous release.
ALTER TABLE "roles" ADD CONSTRAINT "roles_lang_check" CHECK (("roles"."role" = 'operator' and "roles"."lang" is null) or ("roles"."role" = 'moderator' and "roles"."lang" is not null));
--> statement-breakpoint
-- The matching entry or village is part of a correction's identity.
-- compat: The existing writer always records revisions with unique IDs.
ALTER TABLE entry_revisions ADD CONSTRAINT revision_origin_key UNIQUE(entry_id, id);
--> statement-breakpoint
-- compat: The existing writer always records events with unique IDs.
ALTER TABLE village_events ADD CONSTRAINT event_origin_key UNIQUE(village_id, id);
--> statement-breakpoint
-- compat: A correction already refers to the revision of the same entry.
ALTER TABLE moderation_actions ADD CONSTRAINT action_revision_fk FOREIGN KEY (target_entry_id, revision_id) REFERENCES entry_revisions(entry_id, id);
--> statement-breakpoint
-- compat: A village correction already records its own village event.
ALTER TABLE moderation_actions ADD CONSTRAINT action_event_fk FOREIGN KEY (target_village_id, village_event_id) REFERENCES village_events(village_id, id);
--> statement-breakpoint
CREATE FUNCTION revision_control.fixed_action() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ROW(NEW.action, NEW.target_entry_id, NEW.target_village_id, NEW.target_chat_message_id, NEW.target_media_id,
         NEW.target_nushi_answer_id, NEW.acted_as_operator, NEW.revision_id, NEW.village_event_id)
     IS DISTINCT FROM
     ROW(OLD.action, OLD.target_entry_id, OLD.target_village_id, OLD.target_chat_message_id, OLD.target_media_id,
         OLD.target_nushi_answer_id, OLD.acted_as_operator, OLD.revision_id, OLD.village_event_id) THEN
    RAISE EXCEPTION 'Cannot change the subject of a recorded action' USING ERRCODE = '23514';
  END IF;
  IF (OLD.target_user_id IS DISTINCT FROM NEW.target_user_id AND
      (NEW.target_user_id IS DISTINCT FROM 'deleted-member' OR EXISTS (SELECT FROM public."user" WHERE id = OLD.target_user_id)))
     OR (OLD.actor_id IS DISTINCT FROM NEW.actor_id AND
      (NEW.actor_id IS DISTINCT FROM 'deleted-member' OR EXISTS (SELECT FROM public."user" WHERE id = OLD.actor_id))) THEN
    RAISE EXCEPTION 'Only anonymization at account deletion may detach a member' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- compat: Existing anonymization replaces required accounts before deleting them within the same transaction.
CREATE CONSTRAINT TRIGGER fixed_action AFTER UPDATE ON moderation_actions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION revision_control.fixed_action();
