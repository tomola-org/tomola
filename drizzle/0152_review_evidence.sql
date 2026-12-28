-- Compatibility mode keeps one copy in the legacy column. A migration owner
-- switches storage exactly once, after all processes support private evidence.
CREATE SCHEMA evidence;
--> statement-breakpoint
REVOKE ALL ON SCHEMA evidence FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE evidence.access (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  reviewer oid NOT NULL,
  cleaner oid NOT NULL,
  CHECK (reviewer <> cleaner)
);
--> statement-breakpoint
CREATE TABLE evidence.withdrawn (
  revision_id bigint PRIMARY KEY REFERENCES public.entry_revisions(id) ON DELETE RESTRICT,
  entry_id bigint NOT NULL REFERENCES public.entries(id) ON DELETE RESTRICT,
  contents jsonb NOT NULL CHECK (jsonb_typeof(contents) = 'object')
);
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA evidence FROM PUBLIC;
--> statement-breakpoint
-- Re-evaluate custody after the source locks. An appeal on a fix protects
-- that fix, never an unrelated revision number on a different post.
CREATE FUNCTION evidence.held(rev bigint, post bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.moderation_actions a
    WHERE a.revision_id = rev AND a.action = 'fix_entry' AND (
      NOT EXISTS (SELECT FROM public.appeals p WHERE p.action_id = a.id AND p.status <> 'open')
      OR EXISTS (SELECT FROM public.appeals p WHERE p.action_id = a.id AND p.status = 'open')
    )
  ) OR EXISTS (
    SELECT FROM public.entries e LEFT JOIN public.entries t ON t.id = e.thread_id
    WHERE e.id = post AND (e.hidden_at IS NOT NULL OR t.hidden_at IS NOT NULL OR EXISTS (
      SELECT FROM public.appeals p JOIN public.moderation_actions a ON a.id = p.action_id
      WHERE a.target_entry_id = post AND p.status = 'open'
    ))
  )
$$;
--> statement-breakpoint
-- Capture only a real withdrawal, from the old row, before the AFTER trigger
-- removes its mention bindings. Never accept caller-supplied private text.
CREATE FUNCTION evidence.capture() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.entry_id <> OLD.entry_id OR NEW.id <> OLD.id OR
      (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS NULL OR
        (NEW.body <> '' AND NEW.body IS DISTINCT FROM OLD.body) OR
        (NEW.title IS NOT NULL AND NEW.title IS DISTINCT FROM OLD.title)))) THEN
    RAISE EXCEPTION 'Revision identity and withdrawal are final' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT FROM evidence.access) THEN
    IF current_setting('tomola.review_evidence', true) = 'isolated' THEN
      RAISE EXCEPTION 'Private evidence is not active' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.review_copy IS NOT NULL THEN
    RAISE EXCEPTION 'Legacy evidence writes are disabled' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND evidence.held(OLD.id, OLD.entry_id) THEN
    IF NEW.title IS NOT NULL OR NEW.body <> '' THEN
      RAISE EXCEPTION 'Withdrawal must clear the public text' USING ERRCODE = '23514';
    END IF;
    INSERT INTO evidence.withdrawn (revision_id, entry_id, contents)
      VALUES (OLD.id, OLD.entry_id, jsonb_build_object('title', OLD.title, 'body', OLD.body,
        'bindings', coalesce((SELECT bindings FROM public.entry_mention_snapshots
          WHERE entry_id = OLD.entry_id AND revision = OLD.mention_revision FOR SHARE), '[]'::jsonb)));
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- compat: Inactive until the explicit switch. Existing writers retain the old format.
CREATE TRIGGER capture_withdrawal BEFORE INSERT OR UPDATE ON public.entry_revisions
FOR EACH ROW EXECUTE FUNCTION evidence.capture();
--> statement-breakpoint
-- A departing member must not be linked when an old correction is overturned.
CREATE FUNCTION evidence.anonymize() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM evidence.access) THEN
    UPDATE evidence.withdrawn SET contents = jsonb_set(contents, '{bindings}', (
      SELECT jsonb_agg(CASE WHEN b->>'userId' = OLD.id THEN b || '{"userId":null}'::jsonb ELSE b END ORDER BY n)
      FROM jsonb_array_elements(contents->'bindings') WITH ORDINALITY AS binding(b,n)
    )) WHERE contents->'bindings' @> jsonb_build_array(jsonb_build_object('userId', OLD.id));
  ELSIF current_setting('tomola.review_evidence', true) = 'isolated' THEN
    RAISE EXCEPTION 'Private evidence is not active' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
-- compat: The trigger only scrubs the private store after activation.
CREATE TRIGGER anonymize_withdrawn_mentions BEFORE DELETE ON public."user"
FOR EACH ROW EXECUTE FUNCTION evidence.anonymize();
--> statement-breakpoint
CREATE FUNCTION evidence.has_copy(rev bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM evidence.access a JOIN pg_roles r ON r.rolname = session_user
    WHERE r.oid IN (a.reviewer, a.cleaner))
    AND EXISTS (SELECT FROM evidence.withdrawn WHERE revision_id = rev)
$$;
--> statement-breakpoint
-- Session authentication, language configuration and role checks also run in
-- the review service. Only reversal of the original fix may retrieve bindings.
CREATE FUNCTION evidence.read_copy(rev bigint, actor text, purpose text, appeal bigint, verified_operator boolean, enabled jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  item record;
  op boolean;
  moderator boolean;
  original bigint;
BEGIN
  IF NOT EXISTS (SELECT FROM evidence.access a JOIN pg_roles r ON r.oid = a.reviewer WHERE r.rolname = session_user)
    OR actor IS NULL THEN RETURN NULL; END IF;
  SELECT d.contents, e.id, e.lang, e.author_id, e.hidden_at, e.deleted_at, t.author_id AS root_author,
    t.lang AS root_lang, t.hidden_at AS root_hidden, t.deleted_at AS root_deleted, t.village_id
    INTO item
    FROM evidence.withdrawn d
    JOIN public.entry_revisions v ON v.id = d.revision_id AND v.entry_id = d.entry_id AND v.deleted_at IS NOT NULL
    JOIN public.entries e ON e.id = v.entry_id JOIN public.entries t ON t.id = coalesce(e.thread_id, e.id)
    WHERE d.revision_id = rev;
  IF NOT FOUND THEN RETURN NULL; END IF;
  op := verified_operator IS TRUE AND EXISTS (SELECT FROM public.roles WHERE user_id = actor AND role = 'operator')
    AND EXISTS (SELECT FROM public.session s WHERE s.user_id = actor AND s.expires_at > now()
      AND s.created_at > now() - interval '90 days' AND s.reauthentication_method IN ('passkey','google')
      AND s.reauthenticated_at BETWEEN now() - interval '24 hours' AND now());
  moderator := EXISTS (SELECT FROM public.roles WHERE user_id = actor AND role = 'moderator');
  IF NOT op AND NOT moderator THEN RETURN NULL; END IF;
  IF purpose = 'history' THEN
    IF actor = item.author_id OR item.deleted_at IS NOT NULL OR item.root_deleted IS NOT NULL
      OR NOT evidence.held(rev, item.id)
      OR (item.village_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.villages WHERE id = item.village_id
        AND (kind = 'personal' OR (kind IN ('open','invite_public') AND slug IS NOT NULL))))
      OR (item.hidden_at IS NULL AND item.root_hidden IS NULL AND NOT EXISTS (
        SELECT FROM public.appeals p JOIN public.moderation_actions a ON a.id = p.action_id
        WHERE p.status = 'open' AND a.target_entry_id = item.id))
      THEN RETURN NULL; END IF;
    IF NOT op AND (jsonb_typeof(enabled) IS DISTINCT FROM 'array'
      OR (enabled ? item.lang AND NOT EXISTS (SELECT FROM public.roles WHERE user_id = actor AND role = 'moderator' AND lang = item.lang))
      OR (item.root_hidden IS NOT NULL AND actor <> item.root_author AND enabled ? item.root_lang
        AND NOT EXISTS (SELECT FROM public.roles WHERE user_id = actor AND role = 'moderator' AND lang = item.root_lang)))
      THEN RETURN NULL; END IF;
  ELSIF purpose IN ('queue', 'reverse') THEN
    -- Appeals on posts can be decided by a moderator of any language. The
    -- appellant, the actor and the reporter must remain outside the queue.
    SELECT a.revision_id INTO original FROM public.appeals p JOIN public.moderation_actions a ON a.id = p.action_id
      WHERE p.status = 'open' AND a.action = 'fix_entry' AND a.target_entry_id = item.id
        AND a.actor_id IS DISTINCT FROM actor AND p.appellant_id IS DISTINCT FROM actor
        AND NOT EXISTS (SELECT FROM public.reports r WHERE r.entry_id = item.id AND r.reporter_id = actor)
        AND ((purpose = 'queue' AND a.revision_id = rev)
          OR (purpose = 'reverse' AND p.id = appeal AND (a.revision_id = rev OR rev = (
            SELECT min(v.id) FROM public.entry_revisions v WHERE v.entry_id = item.id AND v.id > a.revision_id
          ))));
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF purpose = 'reverse' AND original = rev THEN RETURN item.contents; END IF;
  ELSE RETURN NULL;
  END IF;
  RETURN jsonb_build_object('title', item.contents->'title', 'body', item.contents->'body');
END $$;
--> statement-breakpoint
-- Caller already locks the revision and post. Lock the root as well, then
-- recheck custody and the preservation hold before removing a single copy.
CREATE FUNCTION evidence.prune_copy(rev bigint, final_cleanup boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  post bigint;
  root bigint;
BEGIN
  IF NOT EXISTS (SELECT FROM evidence.access a JOIN pg_roles r ON r.oid = a.cleaner WHERE r.rolname = session_user)
    THEN RETURN false; END IF;
  PERFORM 1 FROM public.retention_hold WHERE id = 1 AND NOT active FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT e.id, coalesce(e.thread_id, e.id) INTO post, root FROM evidence.withdrawn d
    JOIN public.entries e ON e.id = d.entry_id WHERE d.revision_id = rev;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.entries WHERE id = root FOR NO KEY UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.entries WHERE id = post FOR NO KEY UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.entry_revisions WHERE id = rev AND entry_id = post FOR NO KEY UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  IF final_cleanup IS TRUE THEN
    -- Even a protected correction expires with its irreversibly purged
    -- source, unless an appeal still references the post or a report on it.
    IF NOT EXISTS (SELECT FROM public.entries e WHERE e.id = post
      AND e.deleted_at < now() - interval '720 hours' AND e.hidden_at IS NULL
      AND e.body = '' AND e.source_hash IS NULL
      AND NOT EXISTS (SELECT FROM public.moderation_actions a WHERE a.id = e.moderation_action_id AND a.action = 'delete')
      AND NOT EXISTS (SELECT FROM public.appeals p JOIN public.moderation_actions a ON a.id = p.action_id
        LEFT JOIN public.reports r ON r.id = a.report_id WHERE p.status = 'open' AND
        (a.target_entry_id = post OR r.entry_id = post OR a.revision_id IN
          (SELECT id FROM public.entry_revisions WHERE entry_id = post))))
      THEN RETURN false; END IF;
  ELSIF evidence.held(rev, post) THEN RETURN false;
  END IF;
  DELETE FROM evidence.withdrawn WHERE revision_id = rev;
  RETURN FOUND;
END $$;
--> statement-breakpoint
-- Invoker only. The owner grants schema usage and execution of has_copy to
-- both dedicated logins, read_copy to the reviewer, prune_copy to the cleaner.
-- Do not grant access to either table or to the internal trigger helpers.
CREATE FUNCTION evidence.activate(web name, worker name, reviewer name, cleaner name)
-- Legacy withdrawal triggers still resolve their public table names at runtime.
-- Activation runs as the invoker and refuses untrusted writers in public.
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  principal name;
  other_role name;
BEGIN
  IF web IS NULL OR worker IS NULL OR reviewer IS NULL OR cleaner IS NULL THEN
    RAISE EXCEPTION 'Four dedicated logins required'; END IF;
  FOREACH principal IN ARRAY ARRAY[web,worker,reviewer,cleaner] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = principal AND rolcanlogin AND NOT rolsuper
        AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls)
        OR EXISTS (SELECT FROM pg_namespace n WHERE n.nspname = 'evidence' AND pg_has_role(principal, n.nspowner, 'MEMBER'))
        OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'evidence' AND pg_has_role(principal, p.proowner, 'MEMBER'))
        OR EXISTS (SELECT FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'evidence' AND pg_has_role(principal, t.relowner, 'MEMBER'))
        OR has_schema_privilege(principal, 'public', 'CREATE')
        OR has_schema_privilege(principal, 'evidence', 'CREATE')
        OR has_table_privilege(principal, 'evidence.withdrawn', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        OR has_table_privilege(principal, 'evidence.access', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        OR has_function_privilege(principal, 'evidence.activate(name,name,name,name)', 'EXECUTE')
        OR has_schema_privilege(principal, 'evidence', 'USAGE') <> (principal IN (reviewer, cleaner))
        OR has_function_privilege(principal, 'evidence.has_copy(bigint)', 'EXECUTE') <> (principal IN (reviewer, cleaner))
        OR has_function_privilege(principal, 'evidence.read_copy(bigint,text,text,bigint,boolean,jsonb)', 'EXECUTE') <> (principal = reviewer)
        OR has_function_privilege(principal, 'evidence.prune_copy(bigint,boolean)', 'EXECUTE') <> (principal = cleaner)
      THEN RAISE EXCEPTION 'Invalid evidence privileges'; END IF;
    FOREACH other_role IN ARRAY ARRAY[web,worker,reviewer,cleaner] LOOP
      IF other_role <> principal AND pg_has_role(principal, other_role, 'MEMBER')
        THEN RAISE EXCEPTION 'Runtime roles must be separate'; END IF;
    END LOOP;
  END LOOP;
  IF (SELECT count(DISTINCT role_name) FROM unnest(ARRAY[web,worker,reviewer,cleaner]) role_name) <> 4
    THEN RAISE EXCEPTION 'Four dedicated logins required'; END IF;
  LOCK TABLE public.entry_revisions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT FROM evidence.access) THEN RAISE EXCEPTION 'Evidence already isolated'; END IF;
  INSERT INTO evidence.withdrawn(revision_id, entry_id, contents)
    SELECT id, entry_id, review_copy FROM public.entry_revisions WHERE review_copy IS NOT NULL;
  UPDATE public.entry_revisions SET review_copy = NULL WHERE review_copy IS NOT NULL;
  INSERT INTO evidence.access(reviewer, cleaner) VALUES (
    (SELECT oid FROM pg_roles WHERE rolname = reviewer),
    (SELECT oid FROM pg_roles WHERE rolname = cleaner));
END $$;
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA evidence FROM PUBLIC;
