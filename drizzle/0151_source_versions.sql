ALTER TABLE "translation_reports" ADD COLUMN "reported_version_id" text;--> statement-breakpoint
ALTER TABLE "translation_reports" ADD COLUMN "reported_revision" integer;--> statement-breakpoint
ALTER TABLE "translation_revisions" ADD COLUMN "version_id" text;--> statement-breakpoint
ALTER TABLE "translation_revisions" ADD COLUMN "mention_revision" integer;--> statement-breakpoint
ALTER TABLE "translations" ADD COLUMN "version_id" text DEFAULT gen_random_uuid()::text NOT NULL;
--> statement-breakpoint
-- Keep each text in its existing live or historical row. The protected
-- relations below identify versions without copying content, people or hashes.
CREATE TABLE revision_control.entry_versions (
  entry_id bigint NOT NULL REFERENCES public.entries(id) ON DELETE CASCADE,
  version_id uuid NOT NULL DEFAULT gen_random_uuid(),
  last_revision integer,
  history_id bigint UNIQUE,
  erased boolean NOT NULL DEFAULT false,
  PRIMARY KEY (entry_id, version_id),
  UNIQUE (entry_id, last_revision),
  CHECK ((last_revision IS NULL) = (history_id IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX entry_open_version ON revision_control.entry_versions (entry_id) WHERE last_revision IS NULL;
--> statement-breakpoint
CREATE TABLE revision_control.source_states (
  entry_id bigint NOT NULL,
  revision integer NOT NULL,
  version_id uuid NOT NULL,
  lang text,
  lang_code text,
  PRIMARY KEY (entry_id, revision),
  FOREIGN KEY (entry_id, version_id) REFERENCES revision_control.entry_versions ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX source_version_key ON revision_control.source_states(entry_id, version_id);
--> statement-breakpoint
INSERT INTO revision_control.entry_versions (entry_id, last_revision, history_id, erased)
SELECT h.entry_id, h.mention_revision, h.id, h.deleted_at IS NOT NULL
FROM entry_revisions h JOIN entries e ON e.id = h.entry_id
WHERE h.mention_revision < e.mention_revision
  AND NOT (e.deleted_at IS NOT NULL AND e.source_hash IS NULL AND e.body = '');
--> statement-breakpoint
INSERT INTO revision_control.entry_versions (entry_id, erased)
SELECT id, deleted_at IS NOT NULL AND source_hash IS NULL AND body = '' FROM entries;
--> statement-breakpoint
-- Import only observed source numbers. Older language decisions are unknown.
INSERT INTO revision_control.source_states (entry_id, revision, version_id, lang, lang_code)
SELECT r.entry_id, r.revision, v.version_id,
       CASE WHEN r.revision = e.mention_revision AND NOT v.erased THEN e.lang END,
       CASE WHEN r.revision = e.mention_revision AND NOT v.erased THEN e.lang_code END
FROM (
  SELECT id AS entry_id, mention_revision AS revision FROM entries
  UNION SELECT entry_id, mention_revision FROM entry_revisions
  UNION SELECT entry_id, revision FROM entry_mention_snapshots
  UNION SELECT entry_id, mention_revision FROM translations WHERE mention_revision IS NOT NULL
) r JOIN entries e ON e.id = r.entry_id
JOIN LATERAL (
  SELECT version_id, erased FROM revision_control.entry_versions v
  WHERE v.entry_id = r.entry_id AND (v.last_revision IS NULL OR v.last_revision >= r.revision)
  ORDER BY v.last_revision ASC NULLS LAST LIMIT 1
) v ON true WHERE r.revision <= e.mention_revision;
--> statement-breakpoint
CREATE FUNCTION revision_control.advance_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v uuid;
  h bigint;
  purged boolean := NEW.deleted_at IS NOT NULL AND NEW.source_hash IS NULL AND NEW.body = '';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT version_id INTO STRICT v FROM revision_control.entry_versions
      WHERE entry_id = NEW.id AND last_revision IS NULL;
    IF EXISTS (SELECT FROM revision_control.entry_versions WHERE entry_id = NEW.id AND version_id = v AND erased)
        AND (NOT purged OR OLD.mention_revision <> NEW.mention_revision OR (NEW.title IS NOT NULL AND OLD.title IS DISTINCT FROM NEW.title)) THEN
      RAISE EXCEPTION 'Erased source cannot be restored' USING ERRCODE = '23514';
    END IF;
    IF NEW.mention_revision = OLD.mention_revision THEN
      IF purged THEN
        UPDATE revision_control.entry_versions SET erased = true WHERE entry_id = NEW.id AND NOT erased;
        UPDATE revision_control.source_states SET lang = NULL, lang_code = NULL WHERE entry_id = NEW.id;
        UPDATE revision_control.translation_uses SET active = false WHERE entry_id = NEW.id AND active;
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.mention_revision < OLD.mention_revision THEN
      RAISE EXCEPTION 'Source numbers cannot be reused' USING ERRCODE = '23514';
    END IF;
    SELECT id INTO h FROM public.entry_revisions
      WHERE entry_id = NEW.id AND mention_revision = OLD.mention_revision ORDER BY id DESC LIMIT 1;
    IF h IS NOT NULL THEN
      UPDATE revision_control.entry_versions SET history_id = h, last_revision = OLD.mention_revision
        WHERE entry_id = NEW.id AND version_id = v;
      v := NULL;
    ELSIF (OLD.title, OLD.body) IS DISTINCT FROM (NEW.title, NEW.body) THEN
      RAISE EXCEPTION 'Missing historical version' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF v IS NULL THEN
    INSERT INTO revision_control.entry_versions(entry_id, erased) VALUES (NEW.id, purged) RETURNING version_id INTO v;
  END IF;
  INSERT INTO revision_control.source_states(entry_id, revision, version_id, lang, lang_code)
    VALUES (NEW.id, NEW.mention_revision, v, CASE WHEN NOT purged THEN NEW.lang END, CASE WHEN NOT purged THEN NEW.lang_code END);
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.advance_source() FROM PUBLIC;
--> statement-breakpoint
-- compat: The current edit path records the previous source before advancing; language-only changes reuse its version.
CREATE TRIGGER advance_source AFTER INSERT OR UPDATE OF mention_revision, deleted_at, body, title, source_hash
ON public.entries FOR EACH ROW EXECUTE FUNCTION revision_control.advance_source();
--> statement-breakpoint
-- compat: The database assigns the state for both legacy and current writers.
ALTER TABLE public.entries ADD CONSTRAINT entries_current_state_fk FOREIGN KEY (id, mention_revision)
  REFERENCES revision_control.source_states(entry_id, revision) DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
CREATE TABLE revision_control.translation_versions (
  entry_id bigint NOT NULL REFERENCES public.entries(id) ON DELETE CASCADE,
  field text NOT NULL, lang text NOT NULL, kind text NOT NULL,
  version_id text NOT NULL,
  origin_revision integer,
  PRIMARY KEY (entry_id, field, lang, kind, version_id),
  UNIQUE (entry_id, field, lang, version_id),
  FOREIGN KEY (entry_id, origin_revision) REFERENCES revision_control.source_states(entry_id, revision)
    DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
CREATE TABLE revision_control.translation_uses (
  entry_id bigint NOT NULL, field text NOT NULL, lang text NOT NULL, kind text NOT NULL,
  version_id text NOT NULL, revision integer NOT NULL, active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (entry_id, field, lang, kind, version_id, revision),
  FOREIGN KEY (entry_id, field, lang, kind, version_id)
    REFERENCES revision_control.translation_versions ON DELETE CASCADE,
  FOREIGN KEY (entry_id, revision) REFERENCES revision_control.source_states(entry_id, revision)
    DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
CREATE UNIQUE INDEX translation_active_use ON revision_control.translation_uses(entry_id, revision, field, lang, kind) WHERE active;
--> statement-breakpoint
-- compat: Remove only slots pointing to a withdrawn occurrence. Both releases tolerate missing translations.
DELETE FROM translations t USING revision_control.source_states s, revision_control.entry_versions v
WHERE (t.entry_id, t.mention_revision) = (s.entry_id, s.revision)
  AND (v.entry_id, v.version_id) = (s.entry_id, s.version_id) AND v.erased;
--> statement-breakpoint
-- A carried translation's earliest origin is unknowable in the legacy schema.
INSERT INTO revision_control.translation_versions(entry_id, field, lang, kind, version_id)
SELECT entry_id, field, lang, kind, version_id FROM translations;
--> statement-breakpoint
INSERT INTO revision_control.translation_uses (entry_id, field, lang, kind, version_id, revision)
SELECT t.entry_id, t.field, t.lang, t.kind, t.version_id, t.mention_revision
FROM translations t JOIN revision_control.source_states s ON (s.entry_id, s.revision) = (t.entry_id, t.mention_revision)
JOIN revision_control.entry_versions v ON (v.entry_id, v.version_id) = (s.entry_id, s.version_id)
WHERE NOT v.erased;
--> statement-breakpoint
-- compat: The database creates version identities for old and new writers, including upserts.
ALTER TABLE public.translations ADD CONSTRAINT translations_version_fk
FOREIGN KEY (entry_id, field, lang, kind, version_id) REFERENCES revision_control.translation_versions DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
-- compat: The new reference stays null in legacy history records.
ALTER TABLE public.translation_revisions ADD CONSTRAINT translation_history_version_fk
FOREIGN KEY (entry_id, field, lang, kind, version_id) REFERENCES revision_control.translation_versions;
--> statement-breakpoint
-- compat: Existing reports have no inferred reference to a translated version.
ALTER TABLE public.translation_reports ADD CONSTRAINT translation_report_version_fk
FOREIGN KEY (entry_id, field, lang, reported_version_id) REFERENCES revision_control.translation_versions(entry_id, field, lang, version_id);
--> statement-breakpoint
CREATE FUNCTION revision_control.assign_translation_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.entry_id, OLD.lang, OLD.field, OLD.kind) IS DISTINCT FROM (NEW.entry_id, NEW.lang, NEW.field, NEW.kind) THEN
    RAISE EXCEPTION 'Translation slot cannot move' USING ERRCODE = '23514';
  END IF;
  IF (OLD.text, OLD.engine, OLD.model, OLD.prompt_version, OLD.glossary_version, OLD.fallback)
      IS DISTINCT FROM (NEW.text, NEW.engine, NEW.model, NEW.prompt_version, NEW.glossary_version, NEW.fallback) THEN
    NEW.version_id := gen_random_uuid()::text;
  ELSE
    NEW.version_id := OLD.version_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- compat: Old writers need not know the version identifier of their translation slot.
CREATE TRIGGER assign_translation_version BEFORE UPDATE ON public.translations
FOR EACH ROW EXECUTE FUNCTION revision_control.assign_translation_version();
--> statement-breakpoint
CREATE FUNCTION revision_control.track_translation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.version_id, OLD.mention_revision) IS NOT DISTINCT FROM (NEW.version_id, NEW.mention_revision) THEN
    RETURN NEW;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    UPDATE revision_control.translation_uses SET active = false
    WHERE entry_id = OLD.entry_id AND field = OLD.field AND lang = OLD.lang AND kind = OLD.kind AND version_id = OLD.version_id AND active;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'INSERT' OR OLD.version_id <> NEW.version_id THEN
    INSERT INTO revision_control.translation_versions(entry_id, field, lang, kind, version_id, origin_revision)
      VALUES (NEW.entry_id, NEW.field, NEW.lang, NEW.kind, NEW.version_id, NEW.mention_revision);
  END IF;
  IF NEW.mention_revision IS NOT NULL THEN
    INSERT INTO revision_control.translation_uses(entry_id, field, lang, kind, version_id, revision)
      VALUES (NEW.entry_id, NEW.field, NEW.lang, NEW.kind, NEW.version_id, NEW.mention_revision)
      ON CONFLICT (entry_id, field, lang, kind, version_id, revision) DO UPDATE SET active = true;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.track_translation() FROM PUBLIC;
--> statement-breakpoint
-- compat: A language correction may retarget translations before the entry update in the same transaction.
CREATE TRIGGER track_translation AFTER INSERT OR UPDATE OR DELETE ON public.translations
FOR EACH ROW EXECUTE FUNCTION revision_control.track_translation();
--> statement-breakpoint
CREATE FUNCTION revision_control.withdraw_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NULL THEN RETURN NULL; END IF;
  UPDATE revision_control.entry_versions SET erased = true WHERE entry_id = OLD.entry_id AND history_id = OLD.id RETURNING version_id INTO v;
  IF v IS NOT NULL THEN
    UPDATE revision_control.source_states SET lang = NULL, lang_code = NULL WHERE entry_id = OLD.entry_id AND version_id = v;
    UPDATE revision_control.translation_uses u SET active = false FROM revision_control.source_states s
      WHERE u.entry_id = OLD.entry_id AND s.entry_id = u.entry_id AND s.revision = u.revision AND s.version_id = v AND u.active;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.withdraw_version() FROM PUBLIC;
--> statement-breakpoint
-- compat: Legacy deletion and retention paths still use the original revision ID.
CREATE TRIGGER withdraw_version AFTER UPDATE OF deleted_at OR DELETE ON public.entry_revisions
FOR EACH ROW EXECUTE FUNCTION revision_control.withdraw_version();

--> statement-breakpoint
-- Check the surviving row, not an intermediate update in a language change.
-- The version lock serializes delayed results with withdrawal of the source.
CREATE FUNCTION revision_control.check_translation_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target bigint;
  n integer;
BEGIN
  IF TG_TABLE_NAME = 'translations' THEN
    SELECT entry_id, mention_revision INTO target, n FROM public.translations WHERE id = NEW.id;
  ELSE
    SELECT entry_id, mention_revision INTO target, n FROM public.translation_revisions WHERE id = NEW.id;
  END IF;
  IF n IS NULL THEN RETURN NULL; END IF;
  PERFORM 1 FROM revision_control.source_states s JOIN revision_control.entry_versions v
    ON (v.entry_id, v.version_id) = (s.entry_id, s.version_id)
    WHERE s.entry_id = target AND s.revision = n AND NOT v.erased FOR SHARE OF v;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Translation source is unavailable' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.check_translation_source() FROM PUBLIC;
--> statement-breakpoint
-- compat: Both release generations can advance source and translation in either order.
CREATE CONSTRAINT TRIGGER check_translation_source AFTER INSERT OR UPDATE OF mention_revision, entry_id
ON public.translations DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION revision_control.check_translation_source();
--> statement-breakpoint
-- compat: Old history rows without source numbers remain unclassified.
CREATE CONSTRAINT TRIGGER check_translation_source AFTER INSERT OR UPDATE OF mention_revision, entry_id
ON public.translation_revisions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION revision_control.check_translation_source();

--> statement-breakpoint
-- Run the public cleanup as the writer. The existing translation triggers
-- maintain assistant answers using the ordinary application search path.
CREATE FUNCTION revision_control.remove_withdrawn_translations() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  first_rev integer;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.deleted_at IS NULL OR OLD.deleted_at IS NOT NULL) THEN RETURN NULL; END IF;
  -- Whole-post retention has its own bounded cleanup of every translation.
  IF NOT EXISTS (SELECT FROM public.entries WHERE id = OLD.entry_id AND deleted_at IS NULL
      AND mention_revision > OLD.mention_revision) THEN RETURN NULL; END IF;
  SELECT coalesce(max(mention_revision), -1) + 1 INTO first_rev
    FROM public.entry_revisions WHERE entry_id = OLD.entry_id AND mention_revision < OLD.mention_revision;
  DELETE FROM public.translations WHERE entry_id = OLD.entry_id AND mention_revision BETWEEN first_rev AND OLD.mention_revision;
  DELETE FROM public.translation_revisions WHERE entry_id = OLD.entry_id AND mention_revision BETWEEN first_rev AND OLD.mention_revision;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- compat: Legacy deletion also removes the retired translation before commit.
CREATE TRIGGER remove_withdrawn_translations AFTER UPDATE OF deleted_at OR DELETE ON public.entry_revisions
FOR EACH ROW EXECUTE FUNCTION revision_control.remove_withdrawn_translations();
