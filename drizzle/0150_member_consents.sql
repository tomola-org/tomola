CREATE TABLE "member_consents" (
	"user_id" text NOT NULL,
	"purpose" text NOT NULL,
	"version" integer NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "member_consents_user_id_purpose_pk" PRIMARY KEY("user_id","purpose"),
	CONSTRAINT "member_consents_version" CHECK ("member_consents"."version" > 0),
	CONSTRAINT "member_consents_purpose" CHECK ("member_consents"."purpose" in ('trial', 'stance'))
);
--> statement-breakpoint
ALTER TABLE "member_consents" ADD CONSTRAINT "member_consents_user_id_profiles_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("user_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Do not infer missing dates or versions for accounts created by older releases.
INSERT INTO public.member_consents (user_id, purpose, version, accepted_at)
SELECT user_id, purpose, version, accepted_at
FROM public.profiles p, LATERAL (VALUES
    ('trial', p.trial_consent_version, p.trial_consent_at),
    ('stance', p.stance_consent_version, p.stance_consent_at)
  ) AS c(purpose, version, accepted_at)
WHERE version > 0 AND accepted_at IS NOT NULL;
--> statement-breakpoint
-- Both generations still write the profile while older processes are running.
CREATE FUNCTION revision_control.sync_consent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  which text := TG_ARGV[0];
  v integer;
  accepted timestamptz;
BEGIN
  IF which = 'trial' THEN
    v := NEW.trial_consent_version;
    accepted := NEW.trial_consent_at;
  ELSE
    v := NEW.stance_consent_version;
    accepted := NEW.stance_consent_at;
  END IF;
  IF coalesce(v, 0) <= 0 OR accepted IS NULL THEN
    DELETE FROM public.member_consents WHERE user_id = NEW.user_id AND purpose = which;
  ELSE
    INSERT INTO public.member_consents (user_id, purpose, version, accepted_at)
      VALUES (NEW.user_id, which, v, accepted)
      ON CONFLICT (user_id, purpose) DO UPDATE SET version = excluded.version, accepted_at = excluded.accepted_at;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revision_control.sync_consent() FROM PUBLIC;
--> statement-breakpoint
-- compat: Previous versions still write trial consent on the profile.
CREATE TRIGGER sync_trial_consent AFTER INSERT OR UPDATE OF trial_consent_version, trial_consent_at
ON public.profiles FOR EACH ROW EXECUTE FUNCTION revision_control.sync_consent('trial');
--> statement-breakpoint
-- compat: Previous versions still write stance consent on the profile.
CREATE TRIGGER sync_stance_consent AFTER INSERT OR UPDATE OF stance_consent_version, stance_consent_at
ON public.profiles FOR EACH ROW EXECUTE FUNCTION revision_control.sync_consent('stance');
--> statement-breakpoint
-- Older sites may reapply broad DML grants during startup. Only the
-- owner-executed projection above can write on behalf of the application.
CREATE FUNCTION revision_control.require_consent_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT FROM public.profiles WHERE user_id = OLD.user_id) THEN
    RETURN OLD;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid = TG_RELID AND relowner = current_user::regrole) THEN
    RAISE EXCEPTION 'Use the consent projection' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- compat: Legacy writers modify profiles and never update the new projection directly.
CREATE TRIGGER require_consent_owner BEFORE INSERT OR UPDATE OR DELETE ON member_consents
FOR EACH ROW EXECUTE FUNCTION revision_control.require_consent_owner();
