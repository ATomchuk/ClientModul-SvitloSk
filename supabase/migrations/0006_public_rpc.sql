-- 0006_public_rpc.sql
-- Public and authenticated RPC functions for @svitlosk/client (schema svitlosk2).
-- Every SECURITY DEFINER function uses SET search_path = '' and fully qualified names.

CREATE OR REPLACE FUNCTION svitlosk2._require_active_user()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_status svitlosk2.profile_status;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = 'P0001';
  END IF;

  SELECT p.status INTO v_status
  FROM svitlosk2.profiles p
  WHERE p.user_id = v_uid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONSENT_REQUIRED' USING ERRCODE = 'P0001';
  END IF;

  IF v_status = 'blocked'::svitlosk2.profile_status THEN
    RAISE EXCEPTION 'ACCOUNT_BLOCKED' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_uid;
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2._check_rate_limit(
  p_user_id uuid,
  p_scope text,
  p_error_code text DEFAULT 'RATE_LIMITED'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cfg jsonb;
  v_limit integer;
  v_window_sec integer;
  v_count integer;
  v_oldest timestamptz;
  v_retry_after integer;
BEGIN
  SELECT s.rate_limits -> p_scope INTO v_cfg
  FROM svitlosk2.app_settings s
  WHERE s.id = true;

  IF v_cfg IS NULL THEN
    RETURN;
  END IF;

  v_limit := (v_cfg ->> 'limit')::integer;
  v_window_sec := (v_cfg ->> 'windowSeconds')::integer;

  SELECT count(*)::integer, min(e.occurred_at)
  INTO v_count, v_oldest
  FROM svitlosk2.rate_limit_events e
  WHERE e.user_id = p_user_id
    AND e.scope = p_scope
    AND e.occurred_at > pg_catalog.now() - pg_catalog.make_interval(secs => v_window_sec);

  IF v_count >= v_limit THEN
    v_retry_after := GREATEST(
      1,
      pg_catalog.ceil(
        EXTRACT(EPOCH FROM ((v_oldest + pg_catalog.make_interval(secs => v_window_sec)) - pg_catalog.now()))
      )::integer
    );
    RAISE EXCEPTION '%', p_error_code
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object(
              'scope', p_scope,
              'limit', v_limit,
              'retryAfterSeconds', v_retry_after
            )::text;
  END IF;

  INSERT INTO svitlosk2.rate_limit_events (user_id, scope)
  VALUES (p_user_id, p_scope);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.get_public_config()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'schemaVersion', s.schema_version,
    'consentVersion', s.consent_version,
    'limits', pg_catalog.jsonb_build_object(
      'maxLocations', s.max_locations,
      'leadOptions', pg_catalog.coalesce(
        (
          SELECT pg_catalog.jsonb_agg(lo.minutes ORDER BY lo.sort_order)
          FROM svitlosk2.lead_options lo
          WHERE lo.is_enabled = true
        ),
        '[]'::jsonb
      ),
      'locationNameMax', 30,
      'feedbackTextMax', 2000
    ),
    'serverTime', pg_catalog.now()
  )
  FROM svitlosk2.app_settings s
  WHERE s.id = true;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.get_access_snapshot()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_consent_version text;
  v_profile svitlosk2.profiles%ROWTYPE;
  v_last_act timestamptz;
  v_deletion_at timestamptz;
  v_warning_active boolean := false;
BEGIN
  SELECT s.consent_version INTO v_consent_version
  FROM svitlosk2.app_settings s
  WHERE s.id = true;

  IF v_uid IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'guest',
      'currentConsentVersion', v_consent_version,
      'acceptedConsentVersion', NULL,
      'isConsentUpdate', false,
      'inactivityWarningActive', false,
      'inactivityDeletionAt', NULL
    );
  END IF;

  SELECT * INTO v_profile
  FROM svitlosk2.profiles p
  WHERE p.user_id = v_uid;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'needs_consent',
      'currentConsentVersion', v_consent_version,
      'acceptedConsentVersion', NULL,
      'isConsentUpdate', false,
      'inactivityWarningActive', false,
      'inactivityDeletionAt', NULL
    );
  END IF;

  IF v_profile.status = 'blocked'::svitlosk2.profile_status THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'blocked',
      'currentConsentVersion', v_consent_version,
      'acceptedConsentVersion', v_profile.consent_version,
      'isConsentUpdate', false,
      'inactivityWarningActive', false,
      'inactivityDeletionAt', NULL
    );
  END IF;

  IF v_profile.role <> 'admin'::svitlosk2.user_role THEN
    v_last_act := svitlosk2.last_activity(v_uid);
    IF v_last_act > '-infinity'::timestamptz THEN
      v_deletion_at := v_last_act + interval '12 months';
      IF v_deletion_at - interval '14 days' <= pg_catalog.now() THEN
        v_warning_active := true;
      END IF;
    END IF;
  END IF;

  -- v0.2: simple first-sign-in confirmation; existing profiles stay active even if text updates later.
  RETURN pg_catalog.jsonb_build_object(
    'state', 'active',
    'currentConsentVersion', v_consent_version,
    'acceptedConsentVersion', v_profile.consent_version,
    'isConsentUpdate', false,
    'inactivityWarningActive', v_warning_active,
    'inactivityDeletionAt', CASE WHEN v_warning_active THEN v_deletion_at ELSE NULL END
  );
END;
$$;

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
    PERFORM svitlosk2._check_rate_limit(v_uid, 'consent', 'RATE_LIMITED');
    INSERT INTO svitlosk2.profiles (user_id, consent_version, consent_at)
    VALUES (v_uid, v_current_version, pg_catalog.now());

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

CREATE OR REPLACE FUNCTION svitlosk2.get_profile()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_result jsonb;
BEGIN
  SELECT pg_catalog.jsonb_build_object(
    'email', pg_catalog.coalesce(u.email, ''),
    'defaultSubqueue', p.default_subqueue,
    'tomorrowNotify', p.tomorrow_notify,
    'consentVersion', p.consent_version,
    'consentAt', p.consent_at,
    'stayConfirmedAt', p.stay_confirmed_at
  )
  INTO v_result
  FROM svitlosk2.profiles p
  JOIN auth.users u ON u.id = p.user_id
  WHERE p.user_id = v_uid;

  IF v_result IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.update_profile(p_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_key text;
  v_default_subqueue text;
  v_tomorrow_notify boolean;
  v_profile svitlosk2.profiles%ROWTYPE;
BEGIN
  IF p_patch IS NULL OR pg_catalog.jsonb_typeof(p_patch) <> 'object' OR p_patch = '{}'::jsonb THEN
    RAISE EXCEPTION 'VALIDATION_ERROR'
      USING ERRCODE = 'P0001',
            DETAIL = '{"field":"patch","reason":"empty_or_invalid"}'::text;
  END IF;

  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_patch) LOOP
    IF v_key NOT IN ('defaultSubqueue', 'tomorrowNotify') THEN
      RAISE EXCEPTION 'VALIDATION_ERROR'
        USING ERRCODE = 'P0001',
              DETAIL = pg_catalog.jsonb_build_object('field', v_key, 'reason', 'unknown_field')::text;
    END IF;
  END LOOP;

  SELECT * INTO v_profile
  FROM svitlosk2.profiles p
  WHERE p.user_id = v_uid
  FOR UPDATE;

  v_default_subqueue := v_profile.default_subqueue;
  IF p_patch ? 'defaultSubqueue' THEN
    IF pg_catalog.jsonb_typeof(p_patch -> 'defaultSubqueue') = 'null' THEN
      v_default_subqueue := NULL;
    ELSE
      v_default_subqueue := p_patch ->> 'defaultSubqueue';
      IF NOT EXISTS (
        SELECT 1 FROM svitlosk2.subqueues sq
        WHERE sq.code = v_default_subqueue AND sq.is_active = true
      ) THEN
        RAISE EXCEPTION 'SUBQUEUE_UNKNOWN'
          USING ERRCODE = 'P0001',
                DETAIL = pg_catalog.jsonb_build_object('subqueue', v_default_subqueue)::text;
      END IF;
    END IF;
  END IF;

  v_tomorrow_notify := v_profile.tomorrow_notify;
  IF p_patch ? 'tomorrowNotify' THEN
    IF pg_catalog.jsonb_typeof(p_patch -> 'tomorrowNotify') <> 'boolean' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR'
        USING ERRCODE = 'P0001',
              DETAIL = '{"field":"tomorrowNotify","reason":"must_be_boolean"}'::text;
    END IF;
    v_tomorrow_notify := (p_patch ->> 'tomorrowNotify')::boolean;
  END IF;

  UPDATE svitlosk2.profiles
  SET default_subqueue = v_default_subqueue,
      tomorrow_notify = v_tomorrow_notify
  WHERE user_id = v_uid;

  RETURN svitlosk2.get_profile();
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.list_subqueues()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'code', sq.code,
        'queueNo', sq.queue_no,
        'sortOrder', sq.sort_order
      )
      ORDER BY sq.sort_order
    ),
    '[]'::jsonb
  )
  FROM svitlosk2.subqueues sq
  WHERE sq.is_active = true;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.get_lead_options()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.coalesce(
    pg_catalog.jsonb_agg(lo.minutes ORDER BY lo.sort_order),
    '[]'::jsonb
  )
  FROM svitlosk2.lead_options lo
  WHERE lo.is_enabled = true;
$$;

CREATE OR REPLACE FUNCTION svitlosk2._format_location(p_loc svitlosk2.locations)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_loc.id,
    'name', p_loc.name,
    'subqueue', p_loc.subqueue,
    'leadMinutes', p_loc.lead_minutes,
    'quietHours', CASE
      WHEN p_loc.quiet_from IS NULL THEN NULL
      ELSE pg_catalog.jsonb_build_object(
        'from', pg_catalog.to_char(p_loc.quiet_from, 'HH24:MI'),
        'to', pg_catalog.to_char(p_loc.quiet_to, 'HH24:MI')
      )
    END,
    'isActive', p_loc.is_active,
    'createdAt', p_loc.created_at,
    'updatedAt', p_loc.updated_at
  );
$$;

CREATE OR REPLACE FUNCTION svitlosk2.list_locations()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
BEGIN
  RETURN pg_catalog.coalesce(
    (
      SELECT pg_catalog.jsonb_agg(svitlosk2._format_location(l) ORDER BY l.created_at ASC, l.id ASC)
      FROM svitlosk2.locations l
      WHERE l.user_id = v_uid
    ),
    '[]'::jsonb
  );
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.create_location(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_max_locations smallint;
  v_count integer;
  v_name text;
  v_subqueue text;
  v_lead smallint;
  v_is_active boolean := true;
  v_quiet_from time := NULL;
  v_quiet_to time := NULL;
  v_client_request_id uuid := NULL;
  v_existing svitlosk2.locations%ROWTYPE;
  v_created svitlosk2.locations%ROWTYPE;
  v_from_txt text;
  v_to_txt text;
  v_allowed jsonb;
BEGIN
  IF p_input IS NULL OR pg_catalog.jsonb_typeof(p_input) <> 'object' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"input","reason":"invalid"}'::text;
  END IF;

  -- Lock profile row to serialize concurrent creates per user.
  PERFORM 1 FROM svitlosk2.profiles p WHERE p.user_id = v_uid FOR UPDATE;

  IF p_input ? 'clientRequestId' AND pg_catalog.jsonb_typeof(p_input -> 'clientRequestId') = 'string' THEN
    BEGIN
      v_client_request_id := (p_input ->> 'clientRequestId')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"clientRequestId","reason":"invalid_uuid"}'::text;
    END;

    SELECT * INTO v_existing
    FROM svitlosk2.locations l
    WHERE l.user_id = v_uid AND l.client_request_id = v_client_request_id;

    IF FOUND THEN
      RETURN svitlosk2._format_location(v_existing);
    END IF;
  END IF;

  PERFORM svitlosk2._check_rate_limit(v_uid, 'location_write', 'RATE_LIMITED');

  SELECT s.max_locations INTO v_max_locations FROM svitlosk2.app_settings s WHERE s.id = true;
  SELECT count(*)::integer INTO v_count FROM svitlosk2.locations l WHERE l.user_id = v_uid;

  IF v_count >= v_max_locations THEN
    RAISE EXCEPTION 'LOCATION_LIMIT_REACHED'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object('limit', v_max_locations)::text;
  END IF;

  v_name := pg_catalog.btrim(pg_catalog.coalesce(p_input ->> 'name', ''));
  IF pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 30 OR v_name ~ '[\x00-\x1F\x7F]' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR'
      USING ERRCODE = 'P0001',
            DETAIL = '{"field":"name","reason":"length_or_control_chars"}'::text;
  END IF;

  v_subqueue := p_input ->> 'subqueue';
  IF v_subqueue IS NULL OR NOT EXISTS (
    SELECT 1 FROM svitlosk2.subqueues sq WHERE sq.code = v_subqueue AND sq.is_active = true
  ) THEN
    RAISE EXCEPTION 'SUBQUEUE_UNKNOWN'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object('subqueue', v_subqueue)::text;
  END IF;

  BEGIN
    v_lead := (p_input ->> 'leadMinutes')::smallint;
  EXCEPTION WHEN OTHERS THEN
    v_lead := NULL;
  END;

  IF v_lead IS NULL OR NOT EXISTS (
    SELECT 1 FROM svitlosk2.lead_options lo WHERE lo.minutes = v_lead AND lo.is_enabled = true
  ) THEN
    SELECT pg_catalog.coalesce(pg_catalog.jsonb_agg(lo.minutes ORDER BY lo.sort_order), '[]'::jsonb)
    INTO v_allowed
    FROM svitlosk2.lead_options lo WHERE lo.is_enabled = true;
    RAISE EXCEPTION 'LEAD_OPTION_INVALID'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object('allowed', v_allowed)::text;
  END IF;

  IF p_input ? 'isActive' AND pg_catalog.jsonb_typeof(p_input -> 'isActive') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_input -> 'isActive') <> 'boolean' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"isActive","reason":"must_be_boolean"}'::text;
    END IF;
    v_is_active := (p_input ->> 'isActive')::boolean;
  END IF;

  IF p_input ? 'quietHours' AND pg_catalog.jsonb_typeof(p_input -> 'quietHours') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_input -> 'quietHours') <> 'object' THEN
      RAISE EXCEPTION 'QUIET_RANGE_INVALID' USING ERRCODE = 'P0001', DETAIL = '{"field":"quietHours"}'::text;
    END IF;
    v_from_txt := p_input -> 'quietHours' ->> 'from';
    v_to_txt := p_input -> 'quietHours' ->> 'to';
    IF v_from_txt IS NULL OR v_to_txt IS NULL
       OR v_from_txt !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
       OR v_to_txt !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
       OR v_from_txt = v_to_txt THEN
      RAISE EXCEPTION 'QUIET_RANGE_INVALID' USING ERRCODE = 'P0001', DETAIL = '{"field":"quietHours"}'::text;
    END IF;
    v_quiet_from := v_from_txt::time;
    v_quiet_to := v_to_txt::time;
  END IF;

  BEGIN
    INSERT INTO svitlosk2.locations (
      user_id, name, subqueue, lead_minutes, is_active, quiet_from, quiet_to, client_request_id
    )
    VALUES (
      v_uid, v_name, v_subqueue, v_lead, v_is_active, v_quiet_from, v_quiet_to, v_client_request_id
    )
    RETURNING * INTO v_created;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'SUBQUEUE_TAKEN'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object('subqueue', v_subqueue)::text;
  END;

  RETURN svitlosk2._format_location(v_created);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.update_location(p_id uuid, p_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_key text;
  v_loc svitlosk2.locations%ROWTYPE;
  v_name text;
  v_subqueue text;
  v_lead smallint;
  v_is_active boolean;
  v_quiet_from time;
  v_quiet_to time;
  v_from_txt text;
  v_to_txt text;
  v_allowed jsonb;
  v_updated svitlosk2.locations%ROWTYPE;
BEGIN
  IF p_patch IS NULL OR pg_catalog.jsonb_typeof(p_patch) <> 'object' OR p_patch = '{}'::jsonb THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"patch","reason":"empty_or_invalid"}'::text;
  END IF;

  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_patch) LOOP
    IF v_key NOT IN ('name', 'subqueue', 'leadMinutes', 'quietHours', 'isActive') THEN
      RAISE EXCEPTION 'VALIDATION_ERROR'
        USING ERRCODE = 'P0001',
              DETAIL = pg_catalog.jsonb_build_object('field', v_key, 'reason', 'unknown_field')::text;
    END IF;
  END LOOP;

  SELECT * INTO v_loc
  FROM svitlosk2.locations l
  WHERE l.id = p_id AND l.user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  PERFORM svitlosk2._check_rate_limit(v_uid, 'location_write', 'RATE_LIMITED');

  v_name := v_loc.name;
  IF p_patch ? 'name' THEN
    v_name := pg_catalog.btrim(pg_catalog.coalesce(p_patch ->> 'name', ''));
    IF pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 30 OR v_name ~ '[\x00-\x1F\x7F]' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR'
        USING ERRCODE = 'P0001',
              DETAIL = '{"field":"name","reason":"length_or_control_chars"}'::text;
    END IF;
  END IF;

  v_subqueue := v_loc.subqueue;
  IF p_patch ? 'subqueue' THEN
    v_subqueue := p_patch ->> 'subqueue';
    IF v_subqueue IS NULL OR NOT EXISTS (
      SELECT 1 FROM svitlosk2.subqueues sq WHERE sq.code = v_subqueue AND sq.is_active = true
    ) THEN
      RAISE EXCEPTION 'SUBQUEUE_UNKNOWN'
        USING ERRCODE = 'P0001',
              DETAIL = pg_catalog.jsonb_build_object('subqueue', v_subqueue)::text;
    END IF;
  END IF;

  v_lead := v_loc.lead_minutes;
  IF p_patch ? 'leadMinutes' THEN
    BEGIN
      v_lead := (p_patch ->> 'leadMinutes')::smallint;
    EXCEPTION WHEN OTHERS THEN
      v_lead := NULL;
    END;
    IF v_lead IS NULL OR NOT EXISTS (
      SELECT 1 FROM svitlosk2.lead_options lo WHERE lo.minutes = v_lead AND lo.is_enabled = true
    ) THEN
      SELECT pg_catalog.coalesce(pg_catalog.jsonb_agg(lo.minutes ORDER BY lo.sort_order), '[]'::jsonb)
      INTO v_allowed
      FROM svitlosk2.lead_options lo WHERE lo.is_enabled = true;
      RAISE EXCEPTION 'LEAD_OPTION_INVALID'
        USING ERRCODE = 'P0001',
              DETAIL = pg_catalog.jsonb_build_object('allowed', v_allowed)::text;
    END IF;
  END IF;

  v_is_active := v_loc.is_active;
  IF p_patch ? 'isActive' THEN
    IF pg_catalog.jsonb_typeof(p_patch -> 'isActive') <> 'boolean' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"isActive","reason":"must_be_boolean"}'::text;
    END IF;
    v_is_active := (p_patch ->> 'isActive')::boolean;
  END IF;

  v_quiet_from := v_loc.quiet_from;
  v_quiet_to := v_loc.quiet_to;
  IF p_patch ? 'quietHours' THEN
    IF pg_catalog.jsonb_typeof(p_patch -> 'quietHours') = 'null' THEN
      v_quiet_from := NULL;
      v_quiet_to := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_patch -> 'quietHours') = 'object' THEN
      v_from_txt := p_patch -> 'quietHours' ->> 'from';
      v_to_txt := p_patch -> 'quietHours' ->> 'to';
      IF v_from_txt IS NULL OR v_to_txt IS NULL
         OR v_from_txt !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
         OR v_to_txt !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
         OR v_from_txt = v_to_txt THEN
        RAISE EXCEPTION 'QUIET_RANGE_INVALID' USING ERRCODE = 'P0001', DETAIL = '{"field":"quietHours"}'::text;
      END IF;
      v_quiet_from := v_from_txt::time;
      v_quiet_to := v_to_txt::time;
    ELSE
      RAISE EXCEPTION 'QUIET_RANGE_INVALID' USING ERRCODE = 'P0001', DETAIL = '{"field":"quietHours"}'::text;
    END IF;
  END IF;

  BEGIN
    UPDATE svitlosk2.locations
    SET name = v_name,
        subqueue = v_subqueue,
        lead_minutes = v_lead,
        is_active = v_is_active,
        quiet_from = v_quiet_from,
        quiet_to = v_quiet_to
    WHERE id = p_id AND user_id = v_uid
    RETURNING * INTO v_updated;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'SUBQUEUE_TAKEN'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object('subqueue', v_subqueue)::text;
  END;

  RETURN svitlosk2._format_location(v_updated);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.delete_location(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_deleted integer;
BEGIN
  PERFORM svitlosk2._check_rate_limit(v_uid, 'location_write', 'RATE_LIMITED');

  DELETE FROM svitlosk2.locations l
  WHERE l.id = p_id AND l.user_id = v_uid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted = 0 THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  RETURN pg_catalog.jsonb_build_object('deleted', true);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.get_push_state(p_endpoint text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_sub svitlosk2.push_subscriptions%ROWTYPE;
BEGIN
  IF p_endpoint IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_endpoint)) < 10 THEN
    RETURN 'unknown';
  END IF;

  SELECT * INTO v_sub
  FROM svitlosk2.push_subscriptions s
  WHERE s.endpoint = pg_catalog.btrim(p_endpoint);

  IF NOT FOUND OR v_sub.user_id IS DISTINCT FROM v_uid THEN
    RETURN 'lost';
  END IF;

  IF v_sub.revoked_at IS NOT NULL OR v_sub.failed_count >= 5 THEN
    RETURN 'lost';
  END IF;

  RETURN 'subscribed';
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.register_subscription(p_subscription jsonb, p_platform text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_endpoint text;
  v_p256dh text;
  v_auth text;
  v_origin text;
  v_user_agent text;
BEGIN
  IF p_subscription IS NULL OR pg_catalog.jsonb_typeof(p_subscription) <> 'object' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"subscription","reason":"invalid"}'::text;
  END IF;

  PERFORM svitlosk2._check_rate_limit(v_uid, 'subscription_register', 'RATE_LIMITED');

  v_endpoint := pg_catalog.btrim(pg_catalog.coalesce(p_subscription ->> 'endpoint', ''));
  v_p256dh := pg_catalog.btrim(pg_catalog.coalesce(p_subscription -> 'keys' ->> 'p256dh', p_subscription ->> 'p256dh', ''));
  v_auth := pg_catalog.btrim(pg_catalog.coalesce(p_subscription -> 'keys' ->> 'auth', p_subscription ->> 'auth', ''));
  v_origin := pg_catalog.btrim(pg_catalog.coalesce(p_subscription ->> 'origin', ''));
  v_user_agent := pg_catalog.left(pg_catalog.coalesce(p_subscription ->> 'userAgent', ''), 512);

  IF v_endpoint !~ '^https://' OR pg_catalog.char_length(v_endpoint) NOT BETWEEN 10 AND 2048 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"endpoint","reason":"invalid_url"}'::text;
  END IF;

  IF p_platform IS NULL OR p_platform NOT IN ('android', 'ios', 'desktop', 'other') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"platform","reason":"invalid"}'::text;
  END IF;

  INSERT INTO svitlosk2.push_subscriptions (
    user_id, endpoint, p256dh, auth, origin, platform, user_agent, failed_count, last_seen_at, detached_at, revoked_at, revoked_reason
  )
  VALUES (
    v_uid, v_endpoint, v_p256dh, v_auth, v_origin, p_platform, NULLIF(v_user_agent, ''), 0, pg_catalog.now(), NULL, NULL, NULL
  )
  ON CONFLICT (endpoint) DO UPDATE SET
    user_id = EXCLUDED.user_id,
    p256dh = EXCLUDED.p256dh,
    auth = EXCLUDED.auth,
    origin = EXCLUDED.origin,
    platform = EXCLUDED.platform,
    user_agent = EXCLUDED.user_agent,
    failed_count = 0,
    last_seen_at = pg_catalog.now(),
    detached_at = NULL,
    revoked_at = NULL,
    revoked_reason = NULL;

  RETURN pg_catalog.jsonb_build_object('status', 'subscribed');
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.detach_subscription(p_endpoint text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = 'P0001';
  END IF;

  UPDATE svitlosk2.push_subscriptions s
  SET user_id = NULL,
      detached_at = pg_catalog.now(),
      revoked_reason = 'detached'
  WHERE s.endpoint = pg_catalog.btrim(pg_catalog.coalesce(p_endpoint, ''))
    AND s.user_id = v_uid;

  RETURN pg_catalog.jsonb_build_object('detached', true);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.confirm_stay()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_now timestamptz := pg_catalog.now();
BEGIN
  PERFORM svitlosk2._check_rate_limit(v_uid, 'stay_confirm', 'RATE_LIMITED');

  UPDATE svitlosk2.profiles
  SET stay_confirmed_at = v_now,
      inactivity_warned_at = NULL,
      inactivity_warned_for = NULL
  WHERE user_id = v_uid;

  UPDATE svitlosk2.notification_queue
  SET status = 'skipped'::svitlosk2.notification_status,
      skip_reason = 'ineligible'::svitlosk2.skip_reason
  WHERE user_id = v_uid
    AND kind = 'inactivity_warning'::svitlosk2.notification_kind
    AND status = 'pending'::svitlosk2.notification_status;

  RETURN pg_catalog.jsonb_build_object('stayConfirmedAt', v_now);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.submit_feedback(p_category text, p_text text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := svitlosk2._require_active_user();
  v_text text := pg_catalog.btrim(pg_catalog.coalesce(p_text, ''));
  v_id uuid;
  v_created_at timestamptz;
BEGIN
  IF p_category IS NULL OR p_category NOT IN ('bug', 'idea', 'other') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"category","reason":"invalid"}'::text;
  END IF;

  IF pg_catalog.char_length(v_text) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"text","reason":"length"}'::text;
  END IF;

  PERFORM svitlosk2._check_rate_limit(v_uid, 'feedback', 'FEEDBACK_LIMIT_REACHED');

  INSERT INTO svitlosk2.feedback (user_id, category, text)
  VALUES (v_uid, p_category::svitlosk2.feedback_category, v_text)
  RETURNING id, created_at INTO v_id, v_created_at;

  RETURN pg_catalog.jsonb_build_object('id', v_id, 'createdAt', v_created_at);
END;
$$;
