-- compat: Entries already have unique IDs, including replies in the same thread.
ALTER TABLE "entries" ADD CONSTRAINT "entries_thread_entry_key" UNIQUE("thread_id","id");
--> statement-breakpoint
-- compat: The previous reply writer already uses a null parent for direct replies.
ALTER TABLE "entries" ADD CONSTRAINT "entries_thread_parent_fk" FOREIGN KEY ("thread_id","parent_id") REFERENCES "public"."entries"("thread_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- compat: The previous topic and reply writers already supply the required thread fields.
ALTER TABLE "entries" ADD CONSTRAINT "entries_thread_shape" CHECK (("entries"."kind" = 'topic' and "entries"."thread_id" is null and "entries"."parent_id" is null and "entries"."nushi_parent_id" is null)
      or ("entries"."kind" = 'reply' and "entries"."thread_id" is not null and "entries"."thread_id" <> "entries"."id" and "entries"."parent_id" is distinct from "entries"."id"));
--> statement-breakpoint
-- Topics and questions are maintained projections. Only their owner can
-- mutate the projections directly. Existing references keep their delete rules.
CREATE TABLE revision_control.topics (
  entry_id bigint PRIMARY KEY REFERENCES public.entries(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE revision_control.questions (
  entry_id bigint PRIMARY KEY REFERENCES revision_control.topics(entry_id) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO revision_control.topics SELECT id FROM public.entries WHERE kind = 'topic';
--> statement-breakpoint
INSERT INTO revision_control.questions SELECT id FROM public.entries WHERE asks_stance;
--> statement-breakpoint
CREATE FUNCTION revision_control.sync_topic() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.kind = 'topic' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO revision_control.topics VALUES (NEW.id);
    END IF;
    IF NEW.asks_stance THEN
      INSERT INTO revision_control.questions VALUES (NEW.id) ON CONFLICT DO NOTHING;
    ELSIF TG_OP = 'UPDATE' AND OLD.asks_stance THEN
      IF OLD.stance_locked_at IS NOT NULL OR EXISTS (SELECT FROM public.entries WHERE alt_of = NEW.id) THEN
        RAISE EXCEPTION 'Cannot change a referenced question' USING ERRCODE = '23514';
      END IF;
      DELETE FROM revision_control.questions WHERE entry_id = NEW.id;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.sync_topic() FROM PUBLIC;
--> statement-breakpoint
-- compat: Both versions keep publishing topics and questions through entries.
CREATE TRIGGER sync_topic AFTER INSERT OR UPDATE OF asks_stance ON public.entries
FOR EACH ROW EXECUTE FUNCTION revision_control.sync_topic();
--> statement-breakpoint
CREATE FUNCTION revision_control.check_reply() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(OLD.kind, OLD.thread_id, OLD.parent_id, OLD.nushi_parent_id)
    IS DISTINCT FROM ROW(NEW.kind, NEW.thread_id, NEW.parent_id, NEW.nushi_parent_id) THEN
    RAISE EXCEPTION 'Published reply relationships are immutable' USING ERRCODE = '23514';
  END IF;
  -- A self-FK alone permits cycles within a single multi-row INSERT.
  IF NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.entries WHERE id = NEW.parent_id AND thread_id = NEW.thread_id
  ) THEN
    RAISE EXCEPTION 'Reply parent must precede child in its thread' USING ERRCODE = '23503';
  END IF;
  IF NEW.nushi_parent_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.nushi_answers a JOIN public.nushi_requests r ON r.id = a.request_id
    WHERE a.id = NEW.nushi_parent_id AND r.thread_id = NEW.thread_id
  ) THEN
    RAISE EXCEPTION 'Answer belongs to another thread' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- compat: The previous writer already checks parent scope and never reparents published replies.
CREATE TRIGGER check_reply BEFORE INSERT OR UPDATE OF kind, thread_id, parent_id, nushi_parent_id ON public.entries
FOR EACH ROW EXECUTE FUNCTION revision_control.check_reply();
--> statement-breakpoint
CREATE FUNCTION revision_control.fixed_thread() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Answer relationships are immutable' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
-- compat: Updating the request state never changes the thread.
CREATE TRIGGER fixed_request_thread BEFORE UPDATE OF thread_id ON public.nushi_requests
FOR EACH ROW WHEN (OLD.thread_id IS DISTINCT FROM NEW.thread_id) EXECUTE FUNCTION revision_control.fixed_thread();
--> statement-breakpoint
-- compat: Existing answers cannot be reassigned by the previous application.
CREATE TRIGGER fixed_answer_request BEFORE UPDATE OF request_id ON public.nushi_answers
FOR EACH ROW WHEN (OLD.request_id IS DISTINCT FROM NEW.request_id) EXECUTE FUNCTION revision_control.fixed_thread();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM public.entries e JOIN public.nushi_answers a ON e.nushi_parent_id = a.id
    JOIN public.nushi_requests r ON r.id = a.request_id WHERE r.thread_id IS DISTINCT FROM e.thread_id
  ) THEN RAISE EXCEPTION 'Resolve answers outside their threads before migration'; END IF;
  -- Traverse down from direct replies. Cycles (and descendants) are unreachable.
  IF EXISTS (
    WITH RECURSIVE reachable(id) AS (
      SELECT id FROM public.entries WHERE kind = 'reply' AND parent_id IS NULL
      UNION ALL
      SELECT child.id FROM public.entries child JOIN reachable p ON p.id = child.parent_id
    )
    SELECT FROM public.entries e WHERE e.kind = 'reply' AND NOT EXISTS (SELECT FROM reachable WHERE id = e.id)
  ) THEN RAISE EXCEPTION 'Resolve invalid reply chains before migration'; END IF;
END $$;
--> statement-breakpoint
-- compat: Existing entries writes already restrict thread_id to topics.
ALTER TABLE public.entries ADD CONSTRAINT entries_thread_id_topics_fk FOREIGN KEY (thread_id) REFERENCES revision_control.topics(entry_id) ON DELETE NO ACTION;
--> statement-breakpoint
-- compat: Existing follows writes already restrict thread_id to topics.
ALTER TABLE public.follows ADD CONSTRAINT follows_thread_id_topics_fk FOREIGN KEY (thread_id) REFERENCES revision_control.topics(entry_id) ON DELETE CASCADE;
--> statement-breakpoint
-- compat: Existing topic_moves writes already restrict topic_id to topics.
ALTER TABLE public.topic_moves ADD CONSTRAINT topic_moves_topic_id_topics_fk FOREIGN KEY (topic_id) REFERENCES revision_control.topics(entry_id) ON DELETE CASCADE;
--> statement-breakpoint
-- compat: Existing nushi_requests writes already restrict thread_id to topics.
ALTER TABLE public.nushi_requests ADD CONSTRAINT nushi_requests_thread_id_topics_fk FOREIGN KEY (thread_id) REFERENCES revision_control.topics(entry_id) ON DELETE CASCADE;
--> statement-breakpoint
-- compat: Existing stances writes already restrict question_id to questions.
ALTER TABLE public.stances ADD CONSTRAINT stances_question_id_questions_fk FOREIGN KEY (question_id) REFERENCES revision_control.questions(entry_id) ON DELETE NO ACTION;
--> statement-breakpoint
-- compat: Existing stance_changes writes already restrict question_id to questions.
ALTER TABLE public.stance_changes ADD CONSTRAINT stance_changes_question_id_questions_fk FOREIGN KEY (question_id) REFERENCES revision_control.questions(entry_id) ON DELETE NO ACTION;
--> statement-breakpoint
-- compat: Existing entries writes already restrict alt_of to questions.
ALTER TABLE public.entries ADD CONSTRAINT entries_alt_of_questions_fk FOREIGN KEY (alt_of) REFERENCES revision_control.questions(entry_id) ON DELETE SET NULL;
