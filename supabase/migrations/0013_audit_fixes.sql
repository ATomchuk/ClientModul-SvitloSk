-- 0013_audit_fixes.sql
-- Additive audit fixes & owner decisions (30.12.2026):
-- - Decision 1A retention (delivery_log/notification_queue/ingest_log/superseded snapshots 14d,
--   outage_blocks/cron.job_run_details 7d, tomorrow_follow_state 3d, detached/revoked push 3d,
--   rate_limit_events 25h, closed feedback 180d, audit_log 365d).
-- - Advisory locks for guard_last_admin, _check_rate_limit, and accept_consent.
-- - Push subscription validation (keys, origin, SSRF endpoint allow-list) while preserving
--   ON CONFLICT (endpoint) DO UPDATE for shared-browser account switching.
-- - Overlap-window deletion and invalid-interval guard in replace_outage_blocks.
-- - Dispatch tuning (batch 50, deadline 90s) + deadlineMs/maxParallel in claim_due.
-- - service_recheck_dispatch_item() fresh pre-send guardrail RPC.
-- - Batched service_due_account_deletions() + service_can_delete_account() recheck RPC.
-- - Fixed cursor pagination in admin_list_users & admin_list_feedback + admin_get_feedback().
-- - Reschedule svitlosk2_reconcile cron job to every 60 seconds.
--
-- Note: Never use pg_catalog. prefix on SQL keywords (COALESCE, GREATEST, LEAST, NULLIF, char_length).
-- Note: Every SECURITY DEFINER function uses SET search_path = '' and fully qualified object names.

-- 1. Serialize last-admin checks across concurrent transactions (CODE-06).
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
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('svitlosk2.last_admin'));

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

-- 2. Serialize rate-limit check + insert per (user, scope) (CODE-14).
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

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('svitlosk2.rl:' || p_user_id::text || ':' || p_scope)
  );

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

-- 3. Serialize accept_consent per user while preserving 0012 FK insert order (CODE-16).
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

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('svitlosk2.consent:' || v_uid::text)
  );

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

-- 4. Validate keys, origin, and push-host allow-list in register_subscription (CODE-15).
-- Keeps ON CONFLICT (endpoint) DO UPDATE so shared browsers can switch accounts cleanly.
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

  v_endpoint := pg_catalog.btrim(COALESCE(p_subscription ->> 'endpoint', ''));
  v_p256dh := pg_catalog.btrim(COALESCE(p_subscription -> 'keys' ->> 'p256dh', p_subscription ->> 'p256dh', ''));
  v_auth := pg_catalog.btrim(COALESCE(p_subscription -> 'keys' ->> 'auth', p_subscription ->> 'auth', ''));
  v_origin := pg_catalog.btrim(COALESCE(p_subscription ->> 'origin', ''));
  v_user_agent := pg_catalog.left(COALESCE(p_subscription ->> 'userAgent', ''), 512);

  IF v_endpoint !~ '^https://'
     OR char_length(v_endpoint) NOT BETWEEN 10 AND 2048
     OR v_endpoint ~ '^https://[^/]*@'
     OR v_endpoint !~* '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|updates\.push\.opera\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com)(/|$)' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"endpoint","reason":"invalid_url"}'::text;
  END IF;

  IF char_length(v_p256dh) NOT BETWEEN 16 AND 512 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"p256dh","reason":"invalid_length"}'::text;
  END IF;

  IF char_length(v_auth) NOT BETWEEN 8 AND 256 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"auth","reason":"invalid_length"}'::text;
  END IF;

  IF v_origin !~ '^https?://' OR char_length(v_origin) NOT BETWEEN 8 AND 256 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"origin","reason":"invalid_origin"}'::text;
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

-- 5. Replace outage blocks by overlap window & reject invalid interval bounds (CODE-01, CODE-03).
CREATE OR REPLACE FUNCTION svitlosk2.replace_outage_blocks(
  p_dates date[],
  p_blocks jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_min_date date;
  v_max_date date;
  v_win_start timestamptz;
  v_win_end timestamptz;
  v_invalid_count integer := 0;
  v_inserted integer := 0;
BEGIN
  IF p_dates IS NULL OR pg_catalog.array_length(p_dates, 1) IS NULL THEN
    RETURN 0;
  END IF;

  IF p_blocks IS NOT NULL AND pg_catalog.jsonb_typeof(p_blocks) = 'array'
     AND pg_catalog.jsonb_array_length(p_blocks) > 0 THEN
    SELECT count(*)::integer INTO v_invalid_count
    FROM pg_catalog.jsonb_to_recordset(p_blocks) AS x(
      subqueue text,
      starts_at timestamptz,
      ends_at timestamptz,
      merged_across_midnight boolean,
      provisional_end boolean
    )
    WHERE x.starts_at IS NULL OR x.ends_at IS NULL OR x.starts_at >= x.ends_at;

    IF v_invalid_count > 0 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR'
        USING ERRCODE = 'P0001',
              DETAIL = '{"field":"blocks","reason":"invalid_interval_bounds"}'::text;
    END IF;
  END IF;

  SELECT min(d), max(d) INTO v_min_date, v_max_date
  FROM pg_catalog.unnest(p_dates) AS d;

  v_win_start := svitlosk2._kyiv_midnight_utc(v_min_date);
  v_win_end := svitlosk2._kyiv_midnight_utc(v_max_date + 1);

  -- Delete any block overlapping [v_win_start, v_win_end), including cross-midnight blocks
  -- whose start_date was the previous day, while preserving already-finished yesterday blocks.
  DELETE FROM svitlosk2.outage_blocks b
  WHERE b.ends_at > v_win_start
    AND b.starts_at < v_win_end;

  IF p_blocks IS NOT NULL AND pg_catalog.jsonb_typeof(p_blocks) = 'array'
     AND pg_catalog.jsonb_array_length(p_blocks) > 0 THEN
    INSERT INTO svitlosk2.outage_blocks (
      subqueue, starts_at, ends_at, start_date, merged_across_midnight, provisional_end, rebuilt_at
    )
    SELECT
      x.subqueue,
      x.starts_at,
      x.ends_at,
      svitlosk2._kyiv_date(x.starts_at),
      COALESCE(x.merged_across_midnight, false),
      COALESCE(x.provisional_end, false),
      v_now
    FROM pg_catalog.jsonb_to_recordset(p_blocks) AS x(
      subqueue text,
      starts_at timestamptz,
      ends_at timestamptz,
      merged_across_midnight boolean,
      provisional_end boolean
    )
    ON CONFLICT (subqueue, starts_at) DO UPDATE SET
      ends_at = EXCLUDED.ends_at,
      start_date = EXCLUDED.start_date,
      merged_across_midnight = EXCLUDED.merged_across_midnight,
      provisional_end = EXCLUDED.provisional_end,
      rebuilt_at = EXCLUDED.rebuilt_at;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN v_inserted;
END;
$$;

-- 6. Tune dispatch batch size & deadline so a batch finishes well inside the 2-min claim lease (CODE-04).
UPDATE svitlosk2.app_settings
SET dispatch_batch_size = 50,
    dispatch_deadline_ms = 90000
WHERE id = true;

-- 7. Return deadlineMs and maxParallel from claim_due (CODE-04, CODE-13).
CREATE OR REPLACE FUNCTION svitlosk2.claim_due(
  p_batch integer DEFAULT 50,
  p_now timestamptz DEFAULT pg_catalog.now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings svitlosk2.app_settings%ROWTYPE;
  v_limit integer;
  v_tol interval;
  v_token uuid := pg_catalog.gen_random_uuid();
  v_items jsonb;
BEGIN
  SELECT * INTO v_settings FROM svitlosk2.app_settings s WHERE s.id = true;
  v_limit := LEAST(GREATEST(COALESCE(p_batch, v_settings.dispatch_batch_size::integer), 1), 500);
  v_tol := pg_catalog.make_interval(mins => v_settings.tolerance_minutes::integer);

  -- Reclaim stuck claims older than 2 minutes (PUSH-12).
  UPDATE svitlosk2.notification_queue q
  SET status = CASE
        WHEN q.kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind)
             AND (q.planned_send_at + v_tol < p_now OR q.event_at <= p_now)
          THEN 'skipped'::svitlosk2.notification_status
        WHEN q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
             AND p_now >= svitlosk2._kyiv_midnight_utc(q.target_date)
          THEN 'skipped'::svitlosk2.notification_status
        ELSE 'pending'::svitlosk2.notification_status
      END,
      skip_reason = CASE
        WHEN q.kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind)
             AND (q.planned_send_at + v_tol < p_now OR q.event_at <= p_now)
          THEN 'late'::svitlosk2.skip_reason
        WHEN q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
             AND p_now >= svitlosk2._kyiv_midnight_utc(q.target_date)
          THEN 'window_closed'::svitlosk2.skip_reason
        ELSE NULL
      END,
      claimed_at = NULL,
      claim_token = NULL
  WHERE q.status = 'claimed'::svitlosk2.notification_status
    AND q.claimed_at < p_now - interval '2 minutes';

  -- Mark overdue pending items skipped before claiming.
  UPDATE svitlosk2.notification_queue q
  SET status = 'skipped'::svitlosk2.notification_status,
      skip_reason = CASE
        WHEN v_settings.sending_paused THEN 'paused'::svitlosk2.skip_reason
        WHEN q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
          THEN 'window_closed'::svitlosk2.skip_reason
        ELSE 'late'::svitlosk2.skip_reason
      END
  WHERE q.status = 'pending'::svitlosk2.notification_status
    AND (
      (
        q.kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind)
        AND (q.planned_send_at + v_tol < p_now OR q.event_at <= p_now)
      )
      OR (
        q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
        AND p_now >= svitlosk2._kyiv_midnight_utc(q.target_date)
      )
    );

  IF v_settings.sending_paused THEN
    RETURN pg_catalog.jsonb_build_object(
      'paused', true,
      'claimToken', v_token,
      'toleranceMinutes', v_settings.tolerance_minutes,
      'deadlineMs', v_settings.dispatch_deadline_ms,
      'maxParallel', v_settings.dispatch_max_parallel,
      'items', '[]'::jsonb
    );
  END IF;

  WITH picked AS (
    SELECT q.id
    FROM svitlosk2.notification_queue q
    WHERE q.status = 'pending'::svitlosk2.notification_status
      AND q.planned_send_at <= p_now
      AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= p_now)
    ORDER BY
      CASE
        WHEN q.kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind) THEN 1
        WHEN q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind) THEN 2
        ELSE 3
      END ASC,
      COALESCE(q.event_at, q.planned_send_at) ASC,
      q.planned_send_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE svitlosk2.notification_queue q
    SET status = 'claimed'::svitlosk2.notification_status,
        claimed_at = p_now,
        claim_token = v_token
    FROM picked
    WHERE q.id = picked.id
    RETURNING q.*
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', c.id,
        'userId', c.user_id,
        'kind', c.kind::text,
        'locationId', c.location_id,
        'eventAt', c.event_at,
        'targetDate', c.target_date,
        'contentHash', c.content_hash,
        'plannedSendAt', c.planned_send_at,
        'attempts', c.attempts,
        'payload', c.payload,
        'profileStatus', p.status::text,
        'tomorrowNotify', p.tomorrow_notify,
        'locationActive', l.is_active,
        'quietFrom', CASE WHEN l.quiet_from IS NULL THEN NULL ELSE pg_catalog.to_char(l.quiet_from, 'HH24:MI') END,
        'quietTo', CASE WHEN l.quiet_to IS NULL THEN NULL ELSE pg_catalog.to_char(l.quiet_to, 'HH24:MI') END,
        'currentTomorrowHash', (
          SELECT d.content_hash FROM svitlosk2.schedule_datasets d
          WHERE c.target_date IS NOT NULL AND d.date = c.target_date AND d.is_current = true
            AND d.status IN ('initial'::svitlosk2.dataset_status, 'updated'::svitlosk2.dataset_status)
        ),
        'subscriptions', COALESCE(
          (
            SELECT pg_catalog.jsonb_agg(
              pg_catalog.jsonb_build_object(
                'id', s.id,
                'endpoint', s.endpoint,
                'p256dh', s.p256dh,
                'auth', s.auth
              )
            )
            FROM svitlosk2.push_subscriptions s
            WHERE s.user_id = c.user_id
              AND s.revoked_at IS NULL
              AND s.failed_count < 5
          ),
          '[]'::jsonb
        )
      )
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM claimed c
  JOIN svitlosk2.profiles p ON p.user_id = c.user_id
  LEFT JOIN svitlosk2.locations l ON l.id = c.location_id;

  RETURN pg_catalog.jsonb_build_object(
    'paused', false,
    'claimToken', v_token,
    'toleranceMinutes', v_settings.tolerance_minutes,
    'deadlineMs', v_settings.dispatch_deadline_ms,
    'maxParallel', v_settings.dispatch_max_parallel,
    'items', v_items
  );
END;
$$;

-- 8. Fresh pre-send guardrail recheck for dispatch-due (CODE-05).
CREATE OR REPLACE FUNCTION svitlosk2.service_recheck_dispatch_item(
  p_queue_id uuid,
  p_claim_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_paused boolean;
  v_q svitlosk2.notification_queue%ROWTYPE;
  v_p svitlosk2.profiles%ROWTYPE;
  v_l svitlosk2.locations%ROWTYPE;
  v_event_exists boolean;
  v_tmr_hash text;
  v_subs jsonb;
BEGIN
  SELECT s.sending_paused INTO v_paused
  FROM svitlosk2.app_settings s
  WHERE s.id = true;

  IF COALESCE(v_paused, false) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'paused');
  END IF;

  SELECT * INTO v_q
  FROM svitlosk2.notification_queue q
  WHERE q.id = p_queue_id;

  IF NOT FOUND
     OR v_q.status <> 'claimed'::svitlosk2.notification_status
     OR v_q.claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'stale_claim');
  END IF;

  SELECT * INTO v_p
  FROM svitlosk2.profiles p
  WHERE p.user_id = v_q.user_id;

  IF NOT FOUND OR v_p.status <> 'active'::svitlosk2.profile_status THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'ineligible');
  END IF;

  IF v_q.kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind) THEN
    SELECT * INTO v_l
    FROM svitlosk2.locations l
    WHERE l.id = v_q.location_id
      AND l.user_id = v_q.user_id;

    IF NOT FOUND OR NOT v_l.is_active THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'ineligible');
    END IF;

    IF v_q.planned_send_at IS DISTINCT FROM (v_q.event_at - pg_catalog.make_interval(mins => v_l.lead_minutes::integer)) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'schedule_changed');
    END IF;

    IF v_q.kind = 'off_warning'::svitlosk2.notification_kind THEN
      SELECT EXISTS (
        SELECT 1 FROM svitlosk2.outage_blocks b
        WHERE b.subqueue = v_l.subqueue
          AND b.starts_at = v_q.event_at
      ) INTO v_event_exists;
    ELSE
      SELECT EXISTS (
        SELECT 1 FROM svitlosk2.outage_blocks b
        WHERE b.subqueue = v_l.subqueue
          AND b.ends_at = v_q.event_at
          AND b.provisional_end = false
      ) INTO v_event_exists;
    END IF;

    IF NOT v_event_exists THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'schedule_changed');
    END IF;
  ELSIF v_q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind) THEN
    IF NOT v_p.tomorrow_notify THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'ineligible');
    END IF;

    SELECT d.content_hash INTO v_tmr_hash
    FROM svitlosk2.schedule_datasets d
    WHERE v_q.target_date IS NOT NULL
      AND d.date = v_q.target_date
      AND d.is_current = true
      AND d.status IN ('initial'::svitlosk2.dataset_status, 'updated'::svitlosk2.dataset_status);

    IF v_tmr_hash IS NULL OR v_tmr_hash IS DISTINCT FROM v_q.content_hash THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'schedule_changed');
    END IF;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', s.id,
        'endpoint', s.endpoint,
        'p256dh', s.p256dh,
        'auth', s.auth
      )
    ),
    '[]'::jsonb
  )
  INTO v_subs
  FROM svitlosk2.push_subscriptions s
  WHERE s.user_id = v_q.user_id
    AND s.revoked_at IS NULL
    AND s.failed_count < 5;

  IF pg_catalog.jsonb_array_length(v_subs) = 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'ineligible');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'quietFrom', CASE WHEN v_l.quiet_from IS NULL THEN NULL ELSE pg_catalog.to_char(v_l.quiet_from, 'HH24:MI') END,
    'quietTo', CASE WHEN v_l.quiet_to IS NULL THEN NULL ELSE pg_catalog.to_char(v_l.quiet_to, 'HH24:MI') END,
    'subscriptions', v_subs
  );
END;
$$;

REVOKE ALL ON FUNCTION svitlosk2.service_recheck_dispatch_item(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.service_recheck_dispatch_item(uuid, uuid) TO service_role;

-- 9. Batched due deletions + immediate recheck before Auth deleteUser (CODE-02, CODE-23).
DROP FUNCTION IF EXISTS svitlosk2.service_due_account_deletions(timestamptz, boolean);

CREATE OR REPLACE FUNCTION svitlosk2.service_due_account_deletions(
  p_now timestamptz DEFAULT pg_catalog.now(),
  p_include_empty_auth boolean DEFAULT true,
  p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(pg_catalog.jsonb_agg(due.item), '[]'::jsonb)
  FROM (
    SELECT pg_catalog.jsonb_build_object(
      'userId', c.user_id,
      'reason', c.reason
    ) AS item
    FROM (
      SELECT p.user_id, 'inactivity_12m'::text AS reason, p.created_at AS sort_at
      FROM svitlosk2.profiles p
      WHERE p.role <> 'admin'::svitlosk2.user_role
        AND svitlosk2.last_activity(p.user_id) > '-infinity'::timestamptz
        AND svitlosk2.last_activity(p.user_id) + interval '12 months' <= p_now
      UNION ALL
      SELECT u.id AS user_id, 'empty_auth_24h'::text AS reason, u.created_at AS sort_at
      FROM auth.users u
      LEFT JOIN svitlosk2.profiles p ON p.user_id = u.id
      WHERE p_include_empty_auth = true
        AND p.user_id IS NULL
        AND u.created_at < p_now - interval '24 hours'
    ) c
    ORDER BY c.sort_at ASC, c.user_id ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
  ) due;
$$;

REVOKE ALL ON FUNCTION svitlosk2.service_due_account_deletions(timestamptz, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.service_due_account_deletions(timestamptz, boolean, integer) TO service_role;

CREATE OR REPLACE FUNCTION svitlosk2.service_can_delete_account(
  p_user_id uuid,
  p_reason text,
  p_now timestamptz DEFAULT pg_catalog.now()
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_profile svitlosk2.profiles%ROWTYPE;
  v_created_at timestamptz;
  v_last_act timestamptz;
BEGIN
  IF p_user_id IS NULL OR p_reason IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v_profile
  FROM svitlosk2.profiles p
  WHERE p.user_id = p_user_id;

  IF p_reason = 'inactivity_12m' THEN
    IF NOT FOUND OR v_profile.role = 'admin'::svitlosk2.user_role THEN
      RETURN false;
    END IF;
    v_last_act := svitlosk2.last_activity(p_user_id);
    RETURN v_last_act > '-infinity'::timestamptz
       AND v_last_act + interval '12 months' <= p_now;
  ELSIF p_reason = 'empty_auth_24h' THEN
    IF FOUND THEN
      RETURN false;
    END IF;
    SELECT u.created_at INTO v_created_at
    FROM auth.users u
    WHERE u.id = p_user_id;
    RETURN v_created_at IS NOT NULL
       AND v_created_at < p_now - interval '24 hours';
  END IF;

  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION svitlosk2.service_can_delete_account(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.service_can_delete_account(uuid, text, timestamptz) TO service_role;

-- 10. Canonical retention cleanup — Owner Decision 1A (CODE-19, DOC-03).
CREATE OR REPLACE FUNCTION svitlosk2.purge_old(p_now timestamptz DEFAULT pg_catalog.now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_delivery integer;
  v_queue integer;
  v_ingest integer;
  v_blocks integer;
  v_snapshots integer;
  v_tmr integer;
  v_rate integer;
  v_detached integer;
  v_revoked integer;
  v_feedback integer;
  v_audit integer;
  v_cron_runs integer := 0;
BEGIN
  DELETE FROM svitlosk2.delivery_log WHERE sent_at < p_now - interval '14 days';
  GET DIAGNOSTICS v_delivery = ROW_COUNT;

  DELETE FROM svitlosk2.notification_queue
  WHERE status <> 'pending'::svitlosk2.notification_status
    AND updated_at < p_now - interval '14 days';
  GET DIAGNOSTICS v_queue = ROW_COUNT;

  DELETE FROM svitlosk2.ingest_log WHERE received_at < p_now - interval '14 days';
  GET DIAGNOSTICS v_ingest = ROW_COUNT;

  DELETE FROM svitlosk2.outage_blocks WHERE ends_at < p_now - interval '7 days';
  GET DIAGNOSTICS v_blocks = ROW_COUNT;

  DELETE FROM svitlosk2.schedule_datasets
  WHERE is_current = false AND received_at < p_now - interval '14 days';
  GET DIAGNOSTICS v_snapshots = ROW_COUNT;

  DELETE FROM svitlosk2.tomorrow_follow_state
  WHERE target_date < svitlosk2._kyiv_date(p_now) - 3;
  GET DIAGNOSTICS v_tmr = ROW_COUNT;

  DELETE FROM svitlosk2.rate_limit_events WHERE occurred_at < p_now - interval '25 hours';
  GET DIAGNOSTICS v_rate = ROW_COUNT;

  DELETE FROM svitlosk2.push_subscriptions
  WHERE user_id IS NULL AND detached_at < p_now - interval '3 days';
  GET DIAGNOSTICS v_detached = ROW_COUNT;

  DELETE FROM svitlosk2.push_subscriptions
  WHERE revoked_at IS NOT NULL AND revoked_at < p_now - interval '3 days';
  GET DIAGNOSTICS v_revoked = ROW_COUNT;

  DELETE FROM svitlosk2.feedback
  WHERE status = 'closed'::svitlosk2.feedback_status
    AND COALESCE(status_changed_at, updated_at) < p_now - interval '180 days';
  GET DIAGNOSTICS v_feedback = ROW_COUNT;

  DELETE FROM svitlosk2.audit_log WHERE created_at < p_now - interval '365 days';
  GET DIAGNOSTICS v_audit = ROW_COUNT;

  BEGIN
    DELETE FROM cron.job_run_details WHERE start_time < p_now - interval '7 days';
    GET DIAGNOSTICS v_cron_runs = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege OR undefined_table THEN
    v_cron_runs := 0;
  END;

  RETURN pg_catalog.jsonb_build_object(
    'deliveryLog', v_delivery,
    'notificationQueue', v_queue,
    'ingestLog', v_ingest,
    'outageBlocks', v_blocks,
    'scheduleSnapshots', v_snapshots,
    'tomorrowState', v_tmr,
    'rateLimitEvents', v_rate,
    'detachedSubs', v_detached,
    'revokedSubs', v_revoked,
    'feedbackClosed', v_feedback,
    'auditLog', v_audit,
    'cronJobRuns', v_cron_runs
  );
END;
$$;

-- 11. Admin pagination fixes & feedback card endpoint (CODE-12, DOC-09).
CREATE OR REPLACE FUNCTION svitlosk2.admin_list_users(
  p_search text DEFAULT NULL,
  p_filter text DEFAULT NULL,
  p_sort text DEFAULT 'created_desc',
  p_cursor timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sort text := COALESCE(p_sort, 'created_desc');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 50);
  v_raw jsonb;
  v_items jsonb;
  v_next_cursor timestamptz := NULL;
  v_count integer;
  v_last jsonb;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF v_sort NOT IN ('created_desc', 'created_asc', 'last_login_desc') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"sort","reason":"invalid"}'::text;
  END IF;

  IF p_filter IS NOT NULL AND p_filter NOT IN ('blocked') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"filter","reason":"invalid"}'::text;
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(sub.row_data), '[]'::jsonb)
  INTO v_raw
  FROM (
    SELECT pg_catalog.jsonb_build_object(
      'userId', p.user_id,
      'email', COALESCE(u.email, ''),
      'role', p.role,
      'status', p.status,
      'lastSignInAt', u.last_sign_in_at,
      'stayConfirmedAt', p.stay_confirmed_at,
      'tomorrowNotify', p.tomorrow_notify,
      'createdAt', p.created_at
    ) AS row_data
    FROM svitlosk2.profiles p
    JOIN auth.users u ON u.id = p.user_id
    WHERE (p_filter IS NULL OR (p_filter = 'blocked' AND p.status = 'blocked'::svitlosk2.profile_status))
      AND (p_search IS NULL OR pg_catalog.btrim(p_search) = ''
           OR u.email ILIKE '%' || pg_catalog.btrim(p_search) || '%'
           OR p.user_id::text = pg_catalog.btrim(p_search))
      AND (
        p_cursor IS NULL
        OR (v_sort = 'created_desc' AND p.created_at < p_cursor)
        OR (v_sort = 'created_asc' AND p.created_at > p_cursor)
        OR (v_sort = 'last_login_desc' AND COALESCE(u.last_sign_in_at, '-infinity'::timestamptz) < p_cursor)
      )
    ORDER BY
      CASE WHEN v_sort = 'created_asc' THEN p.created_at END ASC,
      CASE WHEN v_sort = 'created_asc' THEN p.user_id END ASC,
      CASE WHEN v_sort = 'last_login_desc' THEN COALESCE(u.last_sign_in_at, '-infinity'::timestamptz) END DESC,
      CASE WHEN v_sort = 'last_login_desc' THEN p.user_id END DESC,
      CASE WHEN v_sort = 'created_desc' THEN p.created_at END DESC,
      p.user_id DESC
    LIMIT v_limit + 1
  ) sub;

  v_count := pg_catalog.jsonb_array_length(v_raw);
  IF v_count > v_limit THEN
    SELECT COALESCE(pg_catalog.jsonb_agg(e.val ORDER BY e.ord), '[]'::jsonb)
    INTO v_items
    FROM (
      SELECT val, ord
      FROM pg_catalog.jsonb_array_elements(v_raw) WITH ORDINALITY AS t(val, ord)
      WHERE ord <= v_limit
    ) e;

    v_last := v_items -> (v_limit - 1);
    IF v_sort = 'last_login_desc' THEN
      v_next_cursor := COALESCE(NULLIF(v_last ->> 'lastSignInAt', '')::timestamptz, '-infinity'::timestamptz);
    ELSE
      v_next_cursor := NULLIF(v_last ->> 'createdAt', '')::timestamptz;
    END IF;
  ELSE
    v_items := v_raw;
  END IF;

  RETURN pg_catalog.jsonb_build_object('items', v_items, 'nextCursor', v_next_cursor);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.admin_list_feedback(
  p_status text DEFAULT NULL,
  p_cursor timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 50);
  v_raw jsonb;
  v_items jsonb;
  v_next_cursor timestamptz := NULL;
  v_count integer;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF p_status IS NOT NULL AND p_status NOT IN ('new', 'read', 'closed') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"status","reason":"invalid"}'::text;
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(sub.row_data), '[]'::jsonb)
  INTO v_raw
  FROM (
    SELECT pg_catalog.jsonb_build_object(
      'id', f.id,
      'userId', f.user_id,
      'category', f.category,
      'preview', pg_catalog.left(f.text, 100),
      'status', f.status,
      'createdAt', f.created_at,
      'statusChangedAt', f.status_changed_at
    ) AS row_data
    FROM svitlosk2.feedback f
    WHERE (p_status IS NULL OR f.status::text = p_status)
      AND (p_cursor IS NULL OR f.created_at < p_cursor)
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT v_limit + 1
  ) sub;

  v_count := pg_catalog.jsonb_array_length(v_raw);
  IF v_count > v_limit THEN
    SELECT COALESCE(pg_catalog.jsonb_agg(e.val ORDER BY e.ord), '[]'::jsonb)
    INTO v_items
    FROM (
      SELECT val, ord
      FROM pg_catalog.jsonb_array_elements(v_raw) WITH ORDINALITY AS t(val, ord)
      WHERE ord <= v_limit
    ) e;

    v_next_cursor := NULLIF((v_items -> (v_limit - 1)) ->> 'createdAt', '')::timestamptz;
  ELSE
    v_items := v_raw;
  END IF;

  RETURN pg_catalog.jsonb_build_object('items', v_items, 'nextCursor', v_next_cursor);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.admin_get_feedback(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.jsonb_build_object(
    'id', f.id,
    'userId', f.user_id,
    'category', f.category,
    'text', f.text,
    'status', f.status,
    'createdAt', f.created_at,
    'statusChangedAt', f.status_changed_at,
    'updatedAt', f.updated_at
  )
  INTO v_result
  FROM svitlosk2.feedback f
  WHERE f.id = p_id;

  IF v_result IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION svitlosk2.admin_get_feedback(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION svitlosk2.admin_get_feedback(uuid) TO authenticated, service_role;

-- 12. Reschedule svitlosk2_reconcile to run every 60 seconds (CODE-08).
DO $$
DECLARE
  v_job_id bigint;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'svitlosk2_reconcile' LIMIT 1;
  IF v_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(v_job_id);
  END IF;
  PERFORM cron.schedule(
    'svitlosk2_reconcile',
    '* * * * *',
    $job$SELECT svitlosk2.reconcile_notifications(pg_catalog.now(), 'cron');$job$
  );
EXCEPTION WHEN insufficient_privilege OR undefined_table THEN
  NULL;
END;
$$;
