-- 0012_fix_accept_consent_order.sql
-- Fix FK ordering on first sign-in: rate_limit_events.user_id references profiles(user_id),
-- so insert profiles row before calling _check_rate_limit (atomic within the same transaction).

CREATE OR REPLACE FUNCTION svitlosk2.accept_consent(p_version text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_current_version text;
  v_existing svitlosk2.profiles%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = 'P0001';
  END IF;

  SELECT s.consent_version INTO v_current_version
  FROM svitlosk2.app_settings s
  WHERE s.id = true;

  IF p_version IS NULL OR pg_catalog.btrim(p_version) <> v_current_version THEN
    RAISE EXCEPTION 'CONSENT_VERSION_MISMATCH'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object('currentVersion', v_current_version)::text;
  END IF;

  SELECT * INTO v_existing
  FROM svitlosk2.profiles p
  WHERE p.user_id = v_uid;

  IF FOUND AND v_existing.status = 'blocked'::svitlosk2.profile_status THEN
    RAISE EXCEPTION 'ACCOUNT_BLOCKED' USING ERRCODE = 'P0001';
  END IF;

  IF NOT FOUND THEN
    INSERT INTO svitlosk2.profiles (user_id, consent_version, consent_at)
    VALUES (v_uid, v_current_version, pg_catalog.now());

    PERFORM svitlosk2._check_rate_limit(v_uid, 'consent', 'RATE_LIMITED');

    INSERT INTO svitlosk2.consent_log (user_id, version, source)
    VALUES (v_uid, v_current_version, 'app');
  ELSIF v_existing.consent_version <> v_current_version THEN
    PERFORM svitlosk2._check_rate_limit(v_uid, 'consent', 'RATE_LIMITED');
    UPDATE svitlosk2.profiles
    SET consent_version = v_current_version,
        consent_at = pg_catalog.now()
    WHERE user_id = v_uid;

    INSERT INTO svitlosk2.consent_log (user_id, version, source)
    VALUES (v_uid, v_current_version, 'app');
  END IF;

  RETURN svitlosk2.get_access_snapshot();
END;
$$;
