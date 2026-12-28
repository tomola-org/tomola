SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- A purged post can have multiple empty history placeholders with number
-- zero. Never choose between conflicting numbers on a surviving post.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM public.entry_revisions r JOIN public.entries e ON e.id = r.entry_id
    WHERE NOT (e.deleted_at IS NOT NULL AND e.source_hash IS NULL AND e.body = '')
    GROUP BY r.entry_id, r.mention_revision, e.mention_revision
    HAVING count(*) > 1 OR r.mention_revision >= e.mention_revision OR r.mention_revision < 0
  ) THEN RAISE EXCEPTION 'Resolve duplicate source numbers before migration'; END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "stance_generation" text DEFAULT gen_random_uuid()::text NOT NULL;
--> statement-breakpoint
-- The consumer of mention bindings reads source text from entries or entry_revisions.
-- Keep the old column for older writers, but do not let them recreate a copy.
CREATE SCHEMA revision_control;
--> statement-breakpoint
REVOKE ALL ON SCHEMA revision_control FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE revision_control.erased_mentions (
  entry_id bigint NOT NULL REFERENCES public.entries(id) ON DELETE CASCADE,
  first_revision integer NOT NULL,
  last_revision integer NOT NULL,
  PRIMARY KEY (entry_id, last_revision),
  CHECK (first_revision >= 0 AND last_revision >= first_revision)
);
--> statement-breakpoint
-- A history row closes an interval. A language-only correction advances the
-- source number inside that interval without creating a new history row.
INSERT INTO revision_control.erased_mentions (entry_id, first_revision, last_revision)
SELECT entry_id, first_revision, last_revision FROM (
  SELECT r.entry_id, coalesce(lag(r.mention_revision) OVER (PARTITION BY r.entry_id ORDER BY r.mention_revision), -1) + 1 AS first_revision,
         r.mention_revision AS last_revision, r.deleted_at
  FROM public.entry_revisions r JOIN public.entries e ON e.id = r.entry_id
  WHERE r.mention_revision < e.mention_revision
    AND NOT (e.deleted_at IS NOT NULL AND e.source_hash IS NULL AND e.body = '')
) ranges WHERE deleted_at IS NOT NULL AND first_revision <= last_revision;
--> statement-breakpoint
-- An old copy with neither a source number nor a hash cannot safely
-- be assigned to a withdrawn version or a surviving version.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM public.entry_revisions r WHERE r.deleted_at IS NOT NULL AND (
      EXISTS (SELECT FROM public.member_signatures t WHERE t.entry_id = r.entry_id AND t.source_hash IS NULL)
      OR EXISTS (SELECT FROM public.translation_revisions t WHERE t.entry_id = r.entry_id AND t.source_hash IS NULL)
      OR EXISTS (SELECT FROM public.translations t WHERE t.entry_id = r.entry_id AND t.mention_revision IS NULL AND t.source_hash IS NULL)
    )
  ) THEN RAISE EXCEPTION 'Resolve unidentified copies of withdrawn sources before migration'; END IF;
END $$;
--> statement-breakpoint
-- Queue just the pre-upgrade requests that need application-level citation
-- handling. Empty this list transactionally with the corresponding cleanup.
CREATE TABLE revision_control.nushi_repairs (
  entry_id bigint NOT NULL,
  first_revision integer NOT NULL,
  last_revision integer NOT NULL,
  PRIMARY KEY (entry_id, last_revision)
);
--> statement-breakpoint
INSERT INTO revision_control.nushi_repairs
SELECT d.* FROM revision_control.erased_mentions d WHERE
  EXISTS (SELECT FROM public.nushi_sources s WHERE s.entry_id = d.entry_id AND s.revision BETWEEN d.first_revision AND d.last_revision)
  OR EXISTS (SELECT FROM public.chat_nushi_sources s WHERE s.entry_id = d.entry_id AND s.revision BETWEEN d.first_revision AND d.last_revision)
  OR EXISTS (SELECT FROM public.nushi_requests s WHERE s.entry_id = d.entry_id AND s.revision BETWEEN d.first_revision AND d.last_revision);
--> statement-breakpoint
-- Reconcile old derivatives before discarding the last historical hashes.
-- Include all possible languages for unnumbered surviving history, using
-- the same zero byte separators as sourceHash. Never retain the scratch set.
CREATE TEMP TABLE retained_source_hashes ON COMMIT DROP AS
WITH affected AS (SELECT DISTINCT entry_id FROM revision_control.erased_mentions),
  originals AS (
    SELECT h.entry_id, h.title, h.body FROM public.entry_revisions h JOIN affected a USING (entry_id)
    WHERE h.deleted_at IS NULL
    UNION ALL SELECT e.id, e.title, e.body FROM public.entries e JOIN affected a ON e.id = a.entry_id
  )
SELECT e.id AS entry_id, e.source_hash FROM public.entries e JOIN affected a ON e.id = a.entry_id
UNION SELECT s.entry_id, s.source_hash FROM public.entry_mention_snapshots s JOIN affected a USING (entry_id)
  WHERE NOT EXISTS (SELECT FROM revision_control.erased_mentions d WHERE d.entry_id = s.entry_id
      AND s.revision BETWEEN d.first_revision AND d.last_revision)
UNION SELECT entry_id, encode(sha256(convert_to(coalesce(title,''),'UTF8') || decode('00','hex') ||
    convert_to(body,'UTF8') || CASE WHEN lang IS NULL THEN ''::bytea ELSE decode('00','hex') || convert_to(lang,'UTF8') END),'hex')
  FROM originals CROSS JOIN unnest(ARRAY[NULL,'ja','en','fr','de','zh-Hant','zh-Hans','ko','th','vi','id','es','other']) lang;
--> statement-breakpoint
CREATE INDEX retained_source_hashes_key ON retained_source_hashes(entry_id, source_hash);
--> statement-breakpoint
CREATE TEMP TABLE retired_source_hashes ON COMMIT DROP AS
WITH candidates AS (
  SELECT entry_id, source_hash FROM public.entry_mention_snapshots
  UNION SELECT entry_id, source_hash FROM public.member_signatures
  UNION SELECT entry_id, source_hash FROM public.translation_revisions
  UNION SELECT entry_id, source_hash FROM public.translations WHERE mention_revision IS NULL
  UNION SELECT entry_id, source_hash FROM public.translation_reports
  UNION SELECT d.entry_id, j.payload->>'sourceHash' FROM public.jobs j
    JOIN (SELECT DISTINCT entry_id FROM revision_control.erased_mentions) d ON j.payload->>'entryId' = d.entry_id::text
)
SELECT c.* FROM candidates c WHERE c.source_hash IS NOT NULL
  AND EXISTS (SELECT FROM revision_control.erased_mentions d WHERE d.entry_id = c.entry_id)
  AND NOT EXISTS (SELECT FROM retained_source_hashes h WHERE (h.entry_id,h.source_hash) = (c.entry_id,c.source_hash));
--> statement-breakpoint
-- compat: Old readers accept missing signatures of withdrawn sources.
DELETE FROM public.member_signatures t USING retired_source_hashes h
WHERE (t.entry_id,t.source_hash) = (h.entry_id,h.source_hash);
--> statement-breakpoint
-- compat: Previous releases can read incomplete translation history.
DELETE FROM public.translation_revisions t USING retired_source_hashes h
WHERE (t.entry_id,t.source_hash) = (h.entry_id,h.source_hash);
--> statement-breakpoint
-- compat: A missing withdrawn translation is never a current translation.
DELETE FROM public.translations t USING retired_source_hashes h
WHERE t.mention_revision IS NULL AND (t.entry_id,t.source_hash) = (h.entry_id,h.source_hash);
--> statement-breakpoint
-- compat: Execution logs for obsolete sources can disappear at retention time.
DELETE FROM public.jobs j USING retired_source_hashes h
WHERE j.payload->>'entryId' = h.entry_id::text AND j.payload->>'sourceHash' = h.source_hash
  AND j.kind IN ('translate_entry','translate_title','measure_divergence','moderation_spam','embed_entry','check_source_language','source_language_receipt');
--> statement-breakpoint
-- compat: Retry reports and spent retry allowances outlive transient paid responses.
UPDATE public.jobs j SET payload = (j.payload - 'paidTranslationCalls') ||
  CASE WHEN j.status = 'running' THEN '{"discardPaidTranslationCalls":true}'::jsonb ELSE '{}'::jsonb END
FROM public.translation_reports r JOIN retired_source_hashes h USING (entry_id,source_hash)
WHERE j.kind = 'retranslate_after_report' AND j.payload->>'reportId' = r.id::text;
--> statement-breakpoint
-- compat: Older readers can render missing cached markup on demand.
UPDATE public.translations t SET html = NULL, card_html = NULL, html_version = 0
FROM public.entries e WHERE e.id = t.entry_id AND t.mention_revision IS NULL
  AND (e.mention_revision <> 0 OR t.source_hash IS NULL OR t.source_hash IS DISTINCT FROM e.source_hash
    OR EXISTS (SELECT FROM public.entry_revisions r WHERE r.entry_id = e.id)
    OR NOT EXISTS (SELECT FROM public.entry_mention_snapshots s WHERE s.entry_id = e.id AND s.revision = 0 AND s.source_hash = e.source_hash));
--> statement-breakpoint
CREATE FUNCTION revision_control.guard_unknown_translation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.mention_revision IS NULL AND (NEW.html IS NOT NULL OR NEW.card_html IS NOT NULL) AND NOT EXISTS (
    SELECT FROM public.entries e JOIN public.entry_mention_snapshots s ON s.entry_id = e.id AND s.revision = 0
    WHERE e.id = NEW.entry_id AND e.mention_revision = 0 AND e.source_hash = NEW.source_hash
      AND s.source_hash = e.source_hash AND NOT EXISTS (SELECT FROM public.entry_revisions r WHERE r.entry_id = e.id)
  ) THEN
    NEW.html := NULL;
    NEW.card_html := NULL;
    NEW.html_version := 0;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- compat: Old clients tolerate missing caches when the destination is unknown.
CREATE TRIGGER guard_unknown_translation BEFORE INSERT OR UPDATE ON public.translations
FOR EACH ROW EXECUTE FUNCTION revision_control.guard_unknown_translation();
--> statement-breakpoint
-- compat: Older readers accept missing bindings for withdrawn sources.
DELETE FROM public.entry_mention_snapshots s USING revision_control.erased_mentions d
WHERE s.entry_id = d.entry_id AND s.revision BETWEEN d.first_revision AND d.last_revision;
--> statement-breakpoint
-- compat: Existing readers get the text from the entry, not from the bindings.
UPDATE public.entry_mention_snapshots SET body = '' WHERE body <> '';
--> statement-breakpoint
CREATE FUNCTION revision_control.protect_mentions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  gone boolean;
BEGIN
  NEW.body := '';
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.entry_id, OLD.revision) IS DISTINCT FROM ROW(NEW.entry_id, NEW.revision) THEN
      RAISE EXCEPTION 'Cannot reassign bindings' USING ERRCODE = '23514';
    END IF;
    -- An anonymization already holds the binding. Do not invert the entry lock.
    RETURN NEW;
  END IF;
  SELECT e.deleted_at IS NOT NULL AND e.body = '' AND e.source_hash IS NULL INTO gone
  FROM public.entries e WHERE e.id = NEW.entry_id FOR NO KEY UPDATE;
  IF NOT FOUND OR gone OR EXISTS (
    SELECT 1 FROM revision_control.erased_mentions
    WHERE entry_id = NEW.entry_id AND NEW.revision BETWEEN first_revision AND last_revision
  ) THEN
    RAISE EXCEPTION 'Mention source is unavailable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.protect_mentions() FROM PUBLIC;
--> statement-breakpoint
-- compat: Old writers may still supply the redundant text and old readers use the bindings alone.
CREATE TRIGGER protect_mentions BEFORE INSERT OR UPDATE ON public.entry_mention_snapshots
FOR EACH ROW EXECUTE FUNCTION revision_control.protect_mentions();
--> statement-breakpoint
CREATE FUNCTION revision_control.erase_mentions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  first_rev integer;
  current_rev integer;
BEGIN
  SELECT e.mention_revision INTO current_rev FROM public.entries e WHERE e.id = OLD.entry_id FOR NO KEY UPDATE;
  -- A retention pass also blanks deleted entries' history, including old
  -- imports with no revision numbering. It must never erase a live source.
  IF OLD.mention_revision >= current_rev THEN RETURN NEW; END IF;
  SELECT coalesce(max(mention_revision), -1) + 1 INTO first_rev
    FROM public.entry_revisions WHERE entry_id = OLD.entry_id AND mention_revision < OLD.mention_revision;
  INSERT INTO revision_control.erased_mentions (entry_id, first_revision, last_revision)
    VALUES (OLD.entry_id, first_rev, OLD.mention_revision) ON CONFLICT DO NOTHING;
  DELETE FROM public.entry_mention_snapshots WHERE entry_id = OLD.entry_id AND revision BETWEEN first_rev AND OLD.mention_revision;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.erase_mentions() FROM PUBLIC;
--> statement-breakpoint
-- compat: Older releases can still delete a revision and their following delete is idempotent.
CREATE TRIGGER erase_mentions AFTER UPDATE OF deleted_at ON public.entry_revisions
FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION revision_control.erase_mentions();
--> statement-breakpoint
-- A legacy writer can still delete a record while the updated app is starting.
-- Rotate once per member, even if a request removes thousands of changes.
CREATE FUNCTION revision_control.rotate_stance_generation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.profiles SET stance_generation = gen_random_uuid()::text
    WHERE user_id IN (SELECT user_id FROM removed_changes);
  RETURN NULL;
END $$;
--> statement-breakpoint
-- compat: Legacy clients ignore the new generation and continue reading their numeric version.
CREATE TRIGGER rotate_stance_generation AFTER DELETE ON public.stance_changes
REFERENCING OLD TABLE AS removed_changes FOR EACH STATEMENT
EXECUTE FUNCTION revision_control.rotate_stance_generation();
