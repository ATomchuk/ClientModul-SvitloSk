-- 0003_profiles_consent.sql
-- Profiles (created only on accept_consent), consent_log, admin/activity helpers, and last-admin guard.

CREATE TABLE IF NOT EXISTS svitlosk2.profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role svitlosk2.user_role NOT NULL DEFAULT 'user',
  status svitlosk2.profile_status NOT NULL DEFAULT 'active',
  default_subqueue text NULL REFERENCES svitlosk2.subqueues(code) ON DELETE SET NULL,
  consent_version text NOT NULL,
  consent_at timestamptz NOT NULL DEFAULT now(),
  stay_confirmed_at timestamptz NULL,
  tomorrow_notify boolean NOT NULL DEFAULT false,
  inactivity_warned_at timestamptz NULL,
  inactivity_warned_for date NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_profiles_status ON svitlosk2.profiles (status);
CREATE INDEX IF NOT EXISTS idx_profiles_admins ON svitlosk2.profiles (role) WHERE role = 'admin';

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON svitlosk2.profiles;
CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON svitlosk2.profiles
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.set_updated_at();

CREATE TABLE IF NOT EXISTS svitlosk2.consent_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'app' CHECK (source = 'app')
);

CREATE INDEX IF NOT EXISTS idx_consent_log_user_accepted ON svitlosk2.consent_log (user_id, accepted_at DESC);

CREATE OR REPLACE FUNCTION svitlosk2.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.coalesce(
    EXISTS (
      SELECT 1
      FROM svitlosk2.profiles p
      WHERE p.user_id = auth.uid()
        AND p.role = 'admin'::svitlosk2.user_role
        AND p.status = 'active'::svitlosk2.profile_status
    ),
    false
  );
$$;

CREATE OR REPLACE FUNCTION svitlosk2.last_activity(p_user_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT GREATEST(
    pg_catalog.coalesce(u.last_sign_in_at, '-infinity'::timestamptz),
    pg_catalog.coalesce(p.stay_confirmed_at, '-infinity'::timestamptz)
  )
  FROM auth.users u
  LEFT JOIN svitlosk2.profiles p ON p.user_id = u.id
  WHERE u.id = p_user_id;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.guard_last_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_other_admins integer;
BEGIN
  IF OLD.role = 'admin'::svitlosk2.user_role AND OLD.status = 'active'::svitlosk2.profile_status THEN
    IF TG_OP = 'DELETE'
       OR NEW.role <> 'admin'::svitlosk2.user_role
       OR NEW.status <> 'active'::svitlosk2.profile_status THEN
      SELECT count(*)::integer INTO v_other_admins
      FROM svitlosk2.profiles p
      WHERE p.user_id <> OLD.user_id
        AND p.role = 'admin'::svitlosk2.user_role
        AND p.status = 'active'::svitlosk2.profile_status;

      IF v_other_admins = 0 THEN
        RAISE EXCEPTION 'INVALID_STATE'
          USING ERRCODE = 'P0001',
                DETAIL = '{"reason":"LAST_ADMIN_PROTECTED"}';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_guard_last_admin ON svitlosk2.profiles;
CREATE TRIGGER trg_profiles_guard_last_admin
  BEFORE UPDATE OR DELETE ON svitlosk2.profiles
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.guard_last_admin();
