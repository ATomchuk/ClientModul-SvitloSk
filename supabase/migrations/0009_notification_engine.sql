-- 0009_notification_engine.sql
-- Notification engine, schedule ingest, reconciliation (Option 5-B smooth midnight),
-- dispatch claiming/recording, inactivity sweep, cleanup, retention purge, stats rollup,
-- and pg_cron HTTP invokers via Vault secrets.
-- Note: Never use pg_catalog. prefix on SQL keywords (COALESCE, GREATEST, LEAST, NULLIF, char_length).
-- Note: Every SECURITY DEFINER function uses SET search_path = '' and fully qualified object names.

CREATE OR REPLACE FUNCTION svitlosk2._kyiv_date(p_ts timestamptz)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT (p_ts AT TIME ZONE 'Europe/Kyiv')::date;
$$;

CREATE OR REPLACE FUNCTION svitlosk2._kyiv_time(p_ts timestamptz)
RETURNS time
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT (p_ts AT TIME ZONE 'Europe/Kyiv')::time;
$$;

CREATE OR REPLACE FUNCTION svitlosk2._kyiv_midnight_utc(p_date date)
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT (p_date::timestamp AT TIME ZONE 'Europe/Kyiv');
$$;

CREATE OR REPLACE FUNCTION svitlosk2._is_quiet_at(
  p_ts timestamptz,
  p_quiet_from time,
  p_quiet_to time
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_quiet_from IS NULL OR p_quiet_to IS NULL THEN false
    WHEN p_quiet_from = p_quiet_to THEN false
    WHEN p_quiet_from < p_quiet_to THEN
      (p_ts AT TIME ZONE 'Europe/Kyiv')::time >= p_quiet_from
      AND (p_ts AT TIME ZONE 'Europe/Kyiv')::time < p_quiet_to
    ELSE
      (p_ts AT TIME ZONE 'Europe/Kyiv')::time >= p_quiet_from
      OR (p_ts AT TIME ZONE 'Europe/Kyiv')::time < p_quiet_to
  END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2._format_kyiv_hhmm(p_ts timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.to_char(p_ts AT TIME ZONE 'Europe/Kyiv', 'HH24:MI');
$$;

CREATE OR REPLACE FUNCTION svitlosk2._format_end_hhmm(p_starts_at timestamptz, p_ends_at timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN (p_ends_at AT TIME ZONE 'Europe/Kyiv')::time = '00:00:00'::time
         AND (p_ends_at AT TIME ZONE 'Europe/Kyiv')::date = ((p_starts_at AT TIME ZONE 'Europe/Kyiv')::date + 1)
    THEN '24:00'
    ELSE pg_catalog.to_char(p_ends_at AT TIME ZONE 'Europe/Kyiv', 'HH24:MI')
  END;
$$;

-- Atomic ingest of 1..2 normalized datasets from Edge Function `ingest-schedule`.
-- Aborts the whole transaction on REVISION_CONFLICT so partial writes never occur.
CREATE OR REPLACE FUNCTION svitlosk2.ingest_schedule(
  p_request_id text,
  p_run_id text,
  p_datasets jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_item jsonb;
  v_key text;
  v_date date;
  v_revision integer;
  v_status_text text;
  v_status svitlosk2.dataset_status;
  v_content_hash text;
  v_normalized jsonb;
  v_source_meta jsonb;
  v_current svitlosk2.schedule_datasets%ROWTYPE;
  v_result text;
  v_message text;
  v_results jsonb := '[]'::jsonb;
  v_tomorrow_date date := svitlosk2._kyiv_date(v_now) + 1;
  v_changed_any boolean := false;
BEGIN
  IF p_datasets IS NULL OR pg_catalog.jsonb_typeof(p_datasets) <> 'array'
     OR pg_catalog.jsonb_array_length(p_datasets) NOT BETWEEN 1 AND 2 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR'
      USING ERRCODE = 'P0001',
            DETAIL = '{"field":"datasets","reason":"must_be_1_to_2_items"}'::text;
  END IF;

  -- Serialize concurrent ingests so revision monotonicity is race-free.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('svitlosk2.ingest_schedule'));

  FOR v_item IN SELECT pg_catalog.jsonb_array_elements(p_datasets) LOOP
    v_key := v_item ->> 'key';
    v_date := (v_item ->> 'date')::date;
    v_revision := (v_item ->> 'revision')::integer;
    v_status_text := v_item ->> 'status';
    v_status := v_status_text::svitlosk2.dataset_status;
    v_content_hash := v_item ->> 'contentHash';
    v_normalized := v_item -> 'normalized';
    v_source_meta := v_item -> 'sourceMeta';
    v_result := NULL;
    v_message := NULL;

    SELECT * INTO v_current
    FROM svitlosk2.schedule_datasets d
    WHERE d.date = v_date AND d.is_current = true
    FOR UPDATE;

    IF v_status = 'waiting'::svitlosk2.dataset_status OR v_revision = 0 THEN
      IF NOT FOUND THEN
        v_result := 'duplicate';
        v_message := 'waiting_no_snapshot';
      ELSIF v_revision < v_current.revision THEN
        v_result := 'ignored_stale';
        v_message := 'stale_waiting_revision';
      ELSE
        UPDATE svitlosk2.schedule_datasets
        SET is_current = false, superseded_at = v_now
        WHERE id = v_current.id;
        v_result := 'accepted_revision';
        v_message := 'superseded_by_waiting';
        v_changed_any := true;
      END IF;
    ELSIF NOT FOUND THEN
      INSERT INTO svitlosk2.schedule_datasets (
        date, revision, status, content_hash, normalized, source_meta, is_current, received_at
      )
      VALUES (
        v_date, v_revision, v_status, v_content_hash, v_normalized, v_source_meta, true, v_now
      );
      v_result := 'accepted';
      v_changed_any := true;
    ELSIF v_current.content_hash = v_content_hash THEN
      v_result := 'duplicate';
    ELSIF v_revision > v_current.revision THEN
      UPDATE svitlosk2.schedule_datasets
      SET is_current = false, superseded_at = v_now
      WHERE id = v_current.id;

      INSERT INTO svitlosk2.schedule_datasets (
        date, revision, status, content_hash, normalized, source_meta, is_current, received_at
      )
      VALUES (
        v_date, v_revision, v_status, v_content_hash, v_normalized, v_source_meta, true, v_now
      );
      v_result := 'accepted_revision';
      v_changed_any := true;

      -- Start/reset debounce timer for tomorrow_changed when a meaningful revision arrives.
      IF v_date = v_tomorrow_date AND v_status IN ('initial'::svitlosk2.dataset_status, 'updated'::svitlosk2.dataset_status) THEN
        UPDATE svitlosk2.tomorrow_follow_state
        SET last_revision_at = v_now
        WHERE target_date = v_date;
      END IF;
    ELSIF v_revision = v_current.revision THEN
      -- Conflict aborts the entire transaction atomically (caller logs rejected after rollback).
      RAISE EXCEPTION 'REVISION_CONFLICT'
        USING ERRCODE = 'P0001',
              DETAIL = pg_catalog.jsonb_build_object(
                'key', v_key,
                'date', v_date,
                'revision', v_revision,
                'existingHash', v_current.content_hash,
                'incomingHash', v_content_hash
              )::text;
    ELSE
      v_result := 'ignored_stale';
      v_message := 'older_revision';
    END IF;

    INSERT INTO svitlosk2.ingest_log (
      request_id, run_id, key, date, revision, content_hash, result, http_status, message, received_at
    )
    VALUES (
      p_request_id, p_run_id, v_key, v_date, v_revision, v_content_hash, v_result, 200, v_message, v_now
    );

    v_results := v_results || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'key', v_key,
        'date', v_date,
        'revision', v_revision,
        'result', v_result,
        'contentHash', v_content_hash,
        'message', v_message
      )
    );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'changed', v_changed_any,
    'results', v_results
  );
END;
$$;

-- Replaces derived outage blocks for the supplied calendar dates atomically.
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
  v_inserted integer := 0;
BEGIN
  IF p_dates IS NULL OR pg_catalog.array_length(p_dates, 1) IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM svitlosk2.outage_blocks b
  WHERE b.start_date = ANY(p_dates);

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
    WHERE x.starts_at < x.ends_at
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

-- Reconciles desired notification queue against current outage_blocks, locations, profiles,
-- and tomorrow schedule snapshots. Implements Option 5-B smooth midnight transition and ADR-0005.
CREATE OR REPLACE FUNCTION svitlosk2.reconcile_notifications(
  p_now timestamptz DEFAULT pg_catalog.now(),
  p_reason text DEFAULT 'scheduled'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings svitlosk2.app_settings%ROWTYPE;
  v_d0 date := svitlosk2._kyiv_date(p_now);
  v_d1 date := v_d0 + 1;
  v_d0_start timestamptz := svitlosk2._kyiv_midnight_utc(v_d0);
  v_d2_start timestamptz := svitlosk2._kyiv_midnight_utc(v_d0 + 2);
  v_local_time time := svitlosk2._kyiv_time(p_now);
  v_tol interval;
  v_debounce interval;
  v_window_start_utc timestamptz;
  v_window_end_utc timestamptz;
  v_tmr_snap svitlosk2.schedule_datasets%ROWTYPE;
  v_has_tmr boolean := false;
  v_tmr_ddmm text;
  v_inserted_loc integer := 0;
  v_updated_loc integer := 0;
  v_skipped_loc integer := 0;
  v_tmr_changes integer := 0;
  v_skipped_late integer := 0;
  v_rec record;
  v_seen boolean;
  v_planned timestamptz;
  v_dedupe text;
  v_payload jsonb;
  v_existing svitlosk2.notification_queue%ROWTYPE;
  v_open_tmr svitlosk2.notification_queue%ROWTYPE;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('svitlosk2.reconcile_notifications'));

  SELECT * INTO v_settings FROM svitlosk2.app_settings s WHERE s.id = true;
  v_tol := pg_catalog.make_interval(mins => v_settings.tolerance_minutes::integer);
  v_debounce := pg_catalog.make_interval(secs => v_settings.tomorrow_debounce_seconds::integer);
  v_window_start_utc := ((v_d0::timestamp + v_settings.tomorrow_window_start) AT TIME ZONE 'Europe/Kyiv');
  v_window_end_utc := svitlosk2._kyiv_midnight_utc(v_d1);
  v_tmr_ddmm := pg_catalog.to_char(v_d1, 'DD.MM');

  -- 1. Build desired set of location warnings (off_warning / on_warning) in temp table.
  -- Option 5-B: suppress `on_warning` when provisional_end = true (D+1 waiting/missing).
  CREATE TEMP TABLE IF NOT EXISTS _desired_loc (
    dedupe_key text PRIMARY KEY,
    user_id uuid NOT NULL,
    location_id uuid NOT NULL,
    kind svitlosk2.notification_kind NOT NULL,
    event_at timestamptz NOT NULL,
    planned_send_at timestamptz NOT NULL,
    is_quiet boolean NOT NULL,
    payload jsonb NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE _desired_loc;

  INSERT INTO _desired_loc (
    dedupe_key, user_id, location_id, kind, event_at, planned_send_at, is_quiet, payload
  )
  SELECT
    'loc:' || l.id::text || ':' || ev.kind_text || ':' ||
      pg_catalog.to_char(ev.event_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    l.user_id,
    l.id,
    ev.kind,
    ev.event_at,
    ev.event_at - pg_catalog.make_interval(mins => l.lead_minutes::integer),
    svitlosk2._is_quiet_at(
      ev.event_at - pg_catalog.make_interval(mins => l.lead_minutes::integer),
      l.quiet_from,
      l.quiet_to
    ),
    pg_catalog.jsonb_build_object(
      'v', 1,
      'kind', ev.kind_text,
      'title', CASE
        WHEN ev.kind_text = 'off_warning' THEN l.name || ': відключення через ' || l.lead_minutes::text || ' хв'
        ELSE l.name || ': світло з’явиться через ' || l.lead_minutes::text || ' хв'
      END,
      'body', CASE
        WHEN ev.kind_text = 'off_warning' THEN
          'Підчерга ' || l.subqueue || ' · ' ||
          svitlosk2._format_kyiv_hhmm(ev.starts_at) || '–' ||
          svitlosk2._format_end_hhmm(ev.starts_at, ev.ends_at)
        ELSE
          'Підчерга ' || l.subqueue || ' · очікуємо о ' ||
          svitlosk2._format_kyiv_hhmm(ev.event_at)
      END,
      'url', '/?view=location&id=' || l.id::text,
      'tag', 'svitlosk:loc:' || pg_catalog.left(l.id::text, 8)
    )
  FROM svitlosk2.locations l
  JOIN svitlosk2.profiles p ON p.user_id = l.user_id
  JOIN (
    SELECT
      b.subqueue,
      'off_warning'::svitlosk2.notification_kind AS kind,
      'off_warning'::text AS kind_text,
      b.starts_at AS event_at,
      b.starts_at,
      b.ends_at
    FROM svitlosk2.outage_blocks b
    WHERE b.starts_at >= v_d0_start AND b.starts_at < v_d2_start
    UNION ALL
    SELECT
      b.subqueue,
      'on_warning'::svitlosk2.notification_kind AS kind,
      'on_warning'::text AS kind_text,
      b.ends_at AS event_at,
      b.starts_at,
      b.ends_at
    FROM svitlosk2.outage_blocks b
    WHERE b.provisional_end = false
      AND b.ends_at >= v_d0_start AND b.ends_at < v_d2_start
  ) ev ON ev.subqueue = l.subqueue
  WHERE l.is_active = true
    AND p.status = 'active'::svitlosk2.profile_status
    AND EXISTS (
      SELECT 1 FROM svitlosk2.push_subscriptions s
      WHERE s.user_id = l.user_id
        AND s.revoked_at IS NULL
        AND s.failed_count < 5
    )
    AND ev.event_at > p_now
    AND (ev.event_at - pg_catalog.make_interval(mins => l.lead_minutes::integer) + v_tol) >= p_now
  ON CONFLICT (dedupe_key) DO NOTHING;

  -- Insert missing desired rows (if already quiet at planned time, mark skipped/quiet).
  INSERT INTO svitlosk2.notification_queue (
    user_id, kind, location_id, event_at, target_date, dedupe_key, planned_send_at,
    status, skip_reason, payload
  )
  SELECT
    d.user_id, d.kind, d.location_id, d.event_at, NULL, d.dedupe_key, d.planned_send_at,
    CASE WHEN d.is_quiet THEN 'skipped'::svitlosk2.notification_status ELSE 'pending'::svitlosk2.notification_status END,
    CASE WHEN d.is_quiet THEN 'quiet'::svitlosk2.skip_reason ELSE NULL END,
    d.payload
  FROM _desired_loc d
  WHERE NOT EXISTS (
    SELECT 1 FROM svitlosk2.notification_queue q WHERE q.dedupe_key = d.dedupe_key
  )
  ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted_loc = ROW_COUNT;

  -- Update open (pending/claimed) rows whose planned_send_at or payload changed (e.g. leadMinutes edit).
  UPDATE svitlosk2.notification_queue q
  SET planned_send_at = d.planned_send_at,
      payload = d.payload,
      status = CASE
        WHEN q.status = 'pending'::svitlosk2.notification_status AND d.is_quiet THEN 'skipped'::svitlosk2.notification_status
        ELSE q.status
      END,
      skip_reason = CASE
        WHEN q.status = 'pending'::svitlosk2.notification_status AND d.is_quiet THEN 'quiet'::svitlosk2.skip_reason
        ELSE q.skip_reason
      END
  FROM _desired_loc d
  WHERE q.dedupe_key = d.dedupe_key
    AND q.status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status)
    AND (
      q.planned_send_at IS DISTINCT FROM d.planned_send_at
      OR q.payload IS DISTINCT FROM d.payload
      OR (q.status = 'pending'::svitlosk2.notification_status AND d.is_quiet)
    );
  GET DIAGNOSTICS v_updated_loc = ROW_COUNT;

  -- Reopen skipped rows (quiet/paused/ineligible/schedule_changed) if no longer quiet and before deadline.
  UPDATE svitlosk2.notification_queue q
  SET status = 'pending'::svitlosk2.notification_status,
      skip_reason = NULL,
      planned_send_at = d.planned_send_at,
      payload = d.payload,
      claimed_at = NULL,
      claim_token = NULL,
      next_attempt_at = NULL
  FROM _desired_loc d
  WHERE q.dedupe_key = d.dedupe_key
    AND q.status = 'skipped'::svitlosk2.notification_status
    AND q.skip_reason IN (
      'quiet'::svitlosk2.skip_reason,
      'paused'::svitlosk2.skip_reason,
      'ineligible'::svitlosk2.skip_reason,
      'schedule_changed'::svitlosk2.skip_reason
    )
    AND d.is_quiet = false
    AND (d.planned_send_at + v_tol) >= p_now;

  -- Cancel open location rows no longer in desired set.
  UPDATE svitlosk2.notification_queue q
  SET status = 'skipped'::svitlosk2.notification_status,
      skip_reason = CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM svitlosk2.locations l
          JOIN svitlosk2.profiles p ON p.user_id = l.user_id
          WHERE l.id = q.location_id
            AND l.is_active = true
            AND p.status = 'active'::svitlosk2.profile_status
        ) OR NOT EXISTS (
          SELECT 1 FROM svitlosk2.push_subscriptions s
          WHERE s.user_id = q.user_id AND s.revoked_at IS NULL AND s.failed_count < 5
        ) THEN 'ineligible'::svitlosk2.skip_reason
        ELSE 'schedule_changed'::svitlosk2.skip_reason
      END,
      claimed_at = NULL,
      claim_token = NULL
  WHERE q.kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind)
    AND q.status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status)
    AND q.event_at >= v_d0_start AND q.event_at < v_d2_start
    AND NOT EXISTS (SELECT 1 FROM _desired_loc d WHERE d.dedupe_key = q.dedupe_key);
  GET DIAGNOSTICS v_skipped_loc = ROW_COUNT;

  -- 2. Reconcile tomorrow_ready / tomorrow_changed (ADR-0005).
  SELECT * INTO v_tmr_snap
  FROM svitlosk2.schedule_datasets d
  WHERE d.date = v_d1
    AND d.is_current = true
    AND d.revision >= 1
    AND d.status IN ('initial'::svitlosk2.dataset_status, 'updated'::svitlosk2.dataset_status);
  v_has_tmr := FOUND;

  -- Cancel open tomorrow_* for users who disabled tomorrow_notify, are blocked, or have no live sub.
  UPDATE svitlosk2.notification_queue q
  SET status = 'skipped'::svitlosk2.notification_status,
      skip_reason = 'ineligible'::svitlosk2.skip_reason,
      claimed_at = NULL,
      claim_token = NULL
  WHERE q.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
    AND q.status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status)
    AND (
      q.target_date <> v_d1
      OR NOT EXISTS (
        SELECT 1 FROM svitlosk2.profiles p
        WHERE p.user_id = q.user_id
          AND p.status = 'active'::svitlosk2.profile_status
          AND p.tomorrow_notify = true
          AND EXISTS (
            SELECT 1 FROM svitlosk2.push_subscriptions s
            WHERE s.user_id = p.user_id AND s.revoked_at IS NULL AND s.failed_count < 5
          )
      )
    );

  IF v_has_tmr THEN
    FOR v_rec IN
      SELECT
        p.user_id,
        t.baseline_hash,
        t.notified_hashes,
        t.changes_sent,
        t.last_revision_at,
        t.ready_sent_at
      FROM svitlosk2.profiles p
      LEFT JOIN svitlosk2.tomorrow_follow_state t
        ON t.user_id = p.user_id AND t.target_date = v_d1
      WHERE p.status = 'active'::svitlosk2.profile_status
        AND p.tomorrow_notify = true
        AND EXISTS (
          SELECT 1 FROM svitlosk2.push_subscriptions s
          WHERE s.user_id = p.user_id AND s.revoked_at IS NULL AND s.failed_count < 5
        )
    LOOP
      v_seen := (
        (v_rec.baseline_hash IS NOT NULL AND v_rec.baseline_hash = v_tmr_snap.content_hash)
        OR (v_rec.notified_hashes IS NOT NULL AND v_tmr_snap.content_hash = ANY(v_rec.notified_hashes))
      );

      IF v_rec.ready_sent_at IS NULL AND v_rec.baseline_hash IS NULL THEN
        -- First appearance of tomorrow schedule -> tomorrow_ready (no 3-min debounce).
        v_planned := CASE
          WHEN v_local_time < v_settings.tomorrow_window_start THEN v_window_start_utc
          ELSE p_now
        END;
        v_dedupe := 'tmr_rdy:' || v_rec.user_id::text || ':' || v_d1::text || ':' || v_tmr_snap.content_hash;
        v_payload := pg_catalog.jsonb_build_object(
          'v', 1,
          'kind', 'tomorrow_ready',
          'title', 'Графік на ' || v_tmr_ddmm || ' з’явився',
          'body', 'Відкрийте застосунок, щоб переглянути',
          'url', '/?view=schedule&date=' || v_d1::text,
          'tag', 'svitlosk:tmr:' || v_d1::text
        );

        -- Cancel any obsolete pending tomorrow_ready for a different content hash.
        UPDATE svitlosk2.notification_queue
        SET status = 'skipped'::svitlosk2.notification_status,
            skip_reason = 'schedule_changed'::svitlosk2.skip_reason,
            claimed_at = NULL,
            claim_token = NULL
        WHERE user_id = v_rec.user_id
          AND target_date = v_d1
          AND kind = 'tomorrow_ready'::svitlosk2.notification_kind
          AND status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status)
          AND dedupe_key <> v_dedupe;

        INSERT INTO svitlosk2.notification_queue (
          user_id, kind, target_date, dedupe_key, content_hash, planned_send_at, status, payload
        )
        VALUES (
          v_rec.user_id, 'tomorrow_ready'::svitlosk2.notification_kind, v_d1,
          v_dedupe, v_tmr_snap.content_hash, v_planned, 'pending'::svitlosk2.notification_status, v_payload
        )
        ON CONFLICT (dedupe_key) DO UPDATE SET
          planned_send_at = EXCLUDED.planned_send_at,
          payload = EXCLUDED.payload
        WHERE svitlosk2.notification_queue.status <> 'sent'::svitlosk2.notification_status;

        v_tmr_changes := v_tmr_changes + 1;

      ELSIF v_local_time >= v_settings.tomorrow_window_start AND v_local_time < v_settings.tomorrow_window_end THEN
        -- Within 18:00-24:00 Kyiv window and user has already seen a baseline or ready notification.
        SELECT * INTO v_open_tmr
        FROM svitlosk2.notification_queue q
        WHERE q.user_id = v_rec.user_id
          AND q.target_date = v_d1
          AND q.kind = 'tomorrow_changed'::svitlosk2.notification_kind
          AND q.status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status)
        LIMIT 1;

        IF v_seen THEN
          -- Returned to an already seen hash -> cancel any open tomorrow_changed.
          IF FOUND THEN
            UPDATE svitlosk2.notification_queue
            SET status = 'skipped'::svitlosk2.notification_status,
                skip_reason = 'schedule_changed'::svitlosk2.skip_reason,
                claimed_at = NULL,
                claim_token = NULL
            WHERE id = v_open_tmr.id;
          END IF;
        ELSIF COALESCE(v_rec.changes_sent, 0) >= v_settings.tomorrow_max_changes THEN
          IF FOUND THEN
            UPDATE svitlosk2.notification_queue
            SET status = 'skipped'::svitlosk2.notification_status,
                skip_reason = 'limit'::svitlosk2.skip_reason,
                claimed_at = NULL,
                claim_token = NULL
            WHERE id = v_open_tmr.id;
          END IF;
        ELSE
          v_planned := GREATEST(p_now, COALESCE(v_rec.last_revision_at, v_tmr_snap.received_at) + v_debounce);
          v_dedupe := 'tmr_chg:' || v_rec.user_id::text || ':' || v_d1::text || ':' || v_tmr_snap.content_hash;
          v_payload := pg_catalog.jsonb_build_object(
            'v', 1,
            'kind', 'tomorrow_changed',
            'title', 'Графік на ' || v_tmr_ddmm || ' змінився',
            'body', 'Відкрийте застосунок, щоб переглянути',
            'url', '/?view=schedule&date=' || v_d1::text,
            'tag', 'svitlosk:tmr:' || v_d1::text
          );

          IF v_planned >= v_window_end_utc THEN
            IF FOUND THEN
              UPDATE svitlosk2.notification_queue
              SET status = 'skipped'::svitlosk2.notification_status,
                  skip_reason = 'window_closed'::svitlosk2.skip_reason,
                  claimed_at = NULL,
                  claim_token = NULL
              WHERE id = v_open_tmr.id;
            END IF;
          ELSIF FOUND THEN
            -- Update the single open tomorrow_changed slot (partial unique index safe).
            SELECT * INTO v_existing
            FROM svitlosk2.notification_queue q
            WHERE q.dedupe_key = v_dedupe AND q.id <> v_open_tmr.id;

            IF v_existing.id IS NOT NULL AND v_existing.status = 'sent'::svitlosk2.notification_status THEN
              UPDATE svitlosk2.notification_queue
              SET status = 'skipped'::svitlosk2.notification_status,
                  skip_reason = 'schedule_changed'::svitlosk2.skip_reason,
                  claimed_at = NULL,
                  claim_token = NULL
              WHERE id = v_open_tmr.id;
            ELSIF v_existing.id IS NOT NULL THEN
              -- Remove conflicting open row, reopen previously skipped/failed hash with latest planned time.
              UPDATE svitlosk2.notification_queue
              SET status = 'skipped'::svitlosk2.notification_status,
                  skip_reason = 'schedule_changed'::svitlosk2.skip_reason,
                  claimed_at = NULL,
                  claim_token = NULL
              WHERE id = v_open_tmr.id;

              IF v_existing.status <> 'failed'::svitlosk2.notification_status THEN
                UPDATE svitlosk2.notification_queue
                SET status = 'pending'::svitlosk2.notification_status,
                    skip_reason = NULL,
                    planned_send_at = v_planned,
                    payload = v_payload,
                    claimed_at = NULL,
                    claim_token = NULL
                WHERE id = v_existing.id;
              END IF;
            ELSE
              UPDATE svitlosk2.notification_queue
              SET dedupe_key = v_dedupe,
                  content_hash = v_tmr_snap.content_hash,
                  planned_send_at = v_planned,
                  payload = v_payload
              WHERE id = v_open_tmr.id
                AND status <> 'sent'::svitlosk2.notification_status;
            END IF;
            v_tmr_changes := v_tmr_changes + 1;
          ELSE
            INSERT INTO svitlosk2.notification_queue (
              user_id, kind, target_date, dedupe_key, content_hash, planned_send_at, status, payload
            )
            VALUES (
              v_rec.user_id, 'tomorrow_changed'::svitlosk2.notification_kind, v_d1,
              v_dedupe, v_tmr_snap.content_hash, v_planned, 'pending'::svitlosk2.notification_status, v_payload
            )
            ON CONFLICT (dedupe_key) DO UPDATE SET
              planned_send_at = EXCLUDED.planned_send_at,
              payload = EXCLUDED.payload
            WHERE svitlosk2.notification_queue.status <> 'sent'::svitlosk2.notification_status;
            v_tmr_changes := v_tmr_changes + 1;
          END IF;
        END IF;
      END IF;
    END LOOP;
  ELSE
    -- Tomorrow snapshot removed/canceled: cancel open tomorrow_* for v_d1.
    UPDATE svitlosk2.notification_queue
    SET status = 'skipped'::svitlosk2.notification_status,
        skip_reason = 'schedule_changed'::svitlosk2.skip_reason,
        claimed_at = NULL,
        claim_token = NULL
    WHERE kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
      AND target_date = v_d1
      AND status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status);
  END IF;

  -- 3. Expire overdue pending location warnings and closed tomorrow windows.
  UPDATE svitlosk2.notification_queue q
  SET status = 'skipped'::svitlosk2.notification_status,
      skip_reason = CASE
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
  GET DIAGNOSTICS v_skipped_late = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object(
    'reason', p_reason,
    'dateToday', v_d0,
    'dateTomorrow', v_d1,
    'insertedLocation', v_inserted_loc,
    'updatedLocation', v_updated_loc,
    'skippedLocation', v_skipped_loc,
    'tomorrowChanges', v_tmr_changes,
    'skippedLate', v_skipped_late
  );
END;
$$;

-- Update `update_profile` to honor TMR-09/TMR-10:
-- enabling tomorrowNotify inside open 18:00-24:00 window with existing tomorrow snapshot
-- sets baseline_hash so tomorrow_ready is NOT sent retroactively.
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
  v_settings svitlosk2.app_settings%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
  v_d1 date := svitlosk2._kyiv_date(v_now) + 1;
  v_local_time time := svitlosk2._kyiv_time(v_now);
  v_tmr_hash text;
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

  -- TMR-09/TMR-10: turning tomorrowNotify ON while window is open & schedule already exists.
  IF v_tomorrow_notify = true AND v_profile.tomorrow_notify = false THEN
    SELECT * INTO v_settings FROM svitlosk2.app_settings s WHERE s.id = true;
    IF v_local_time >= v_settings.tomorrow_window_start AND v_local_time < v_settings.tomorrow_window_end THEN
      SELECT d.content_hash INTO v_tmr_hash
      FROM svitlosk2.schedule_datasets d
      WHERE d.date = v_d1
        AND d.is_current = true
        AND d.revision >= 1
        AND d.status IN ('initial'::svitlosk2.dataset_status, 'updated'::svitlosk2.dataset_status);

      IF v_tmr_hash IS NOT NULL THEN
        INSERT INTO svitlosk2.tomorrow_follow_state (user_id, target_date, baseline_hash)
        VALUES (v_uid, v_d1, v_tmr_hash)
        ON CONFLICT (user_id, target_date) DO UPDATE SET
          baseline_hash = EXCLUDED.baseline_hash;
      END IF;
    END IF;
  ELSIF v_tomorrow_notify = false AND v_profile.tomorrow_notify = true THEN
    UPDATE svitlosk2.notification_queue
    SET status = 'skipped'::svitlosk2.notification_status,
        skip_reason = 'ineligible'::svitlosk2.skip_reason,
        claimed_at = NULL,
        claim_token = NULL
    WHERE user_id = v_uid
      AND kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
      AND status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status);
  END IF;

  RETURN svitlosk2.get_profile();
END;
$$;

-- Claims due notifications atomically for dispatch-due Edge Function.
CREATE OR REPLACE FUNCTION svitlosk2.claim_due(
  p_batch integer DEFAULT 100,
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
    'items', v_items
  );
END;
$$;

-- Records final outcome of a claimed notification and its per-subscription delivery results.
CREATE OR REPLACE FUNCTION svitlosk2.record_dispatch_result(
  p_queue_id uuid,
  p_claim_token uuid,
  p_final_status text,
  p_skip_reason text DEFAULT NULL,
  p_next_attempt_at timestamptz DEFAULT NULL,
  p_attempts integer DEFAULT NULL,
  p_deliveries jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row svitlosk2.notification_queue%ROWTYPE;
  v_del jsonb;
  v_sub_id uuid;
  v_http smallint;
  v_err text;
  v_lat integer;
  v_attempt smallint;
  v_next_hashes text[];
BEGIN
  SELECT * INTO v_row
  FROM svitlosk2.notification_queue q
  WHERE q.id = p_queue_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('updated', false, 'reason', 'not_found');
  END IF;

  IF v_row.status = 'sent'::svitlosk2.notification_status THEN
    RETURN pg_catalog.jsonb_build_object('updated', false, 'reason', 'already_sent');
  END IF;

  IF v_row.claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN pg_catalog.jsonb_build_object('updated', false, 'reason', 'claim_token_mismatch');
  END IF;

  -- Log each subscription delivery attempt and update subscription health.
  IF p_deliveries IS NOT NULL AND pg_catalog.jsonb_typeof(p_deliveries) = 'array' THEN
    FOR v_del IN SELECT pg_catalog.jsonb_array_elements(p_deliveries) LOOP
      v_sub_id := NULLIF(v_del ->> 'subscriptionId', '')::uuid;
      v_http := NULLIF(v_del ->> 'httpStatus', '')::smallint;
      v_err := NULLIF(v_del ->> 'errorCode', '');
      v_lat := NULLIF(v_del ->> 'latencyMs', '')::integer;
      v_attempt := GREATEST(1, COALESCE(p_attempts, v_row.attempts + 1))::smallint;

      INSERT INTO svitlosk2.delivery_log (
        queue_id, subscription_id, attempt_no, http_status, error_code, sent_at, latency_ms
      )
      VALUES (p_queue_id, v_sub_id, v_attempt, v_http, v_err, v_now, v_lat);

      IF v_sub_id IS NOT NULL THEN
        IF v_http IN (200, 201, 202, 204) THEN
          UPDATE svitlosk2.push_subscriptions
          SET failed_count = 0, last_success_at = v_now
          WHERE id = v_sub_id;
        ELSIF v_http IN (404, 410) OR v_err = 'gone' THEN
          UPDATE svitlosk2.push_subscriptions
          SET revoked_at = v_now, revoked_reason = 'gone'
          WHERE id = v_sub_id AND revoked_at IS NULL;
        ELSIF v_err IN ('network', 'timeout', 'retryable', 'other') THEN
          UPDATE svitlosk2.push_subscriptions
          SET failed_count = failed_count + 1
          WHERE id = v_sub_id AND revoked_at IS NULL;
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF p_final_status = 'sent' THEN
    UPDATE svitlosk2.notification_queue
    SET status = 'sent'::svitlosk2.notification_status,
        skip_reason = NULL,
        sent_at = v_now,
        attempts = GREATEST(attempts, COALESCE(p_attempts, attempts + 1))::smallint,
        next_attempt_at = NULL,
        claimed_at = NULL,
        claim_token = NULL
    WHERE id = p_queue_id;

    -- ADR-0005: commit tomorrow_follow_state strictly on `sent`.
    IF v_row.kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
       AND v_row.target_date IS NOT NULL AND v_row.content_hash IS NOT NULL THEN
      INSERT INTO svitlosk2.tomorrow_follow_state (
        user_id, target_date, baseline_hash, last_notified_hash, notified_hashes,
        changes_sent, ready_sent_at
      )
      VALUES (
        v_row.user_id,
        v_row.target_date,
        CASE WHEN v_row.kind = 'tomorrow_ready'::svitlosk2.notification_kind THEN v_row.content_hash ELSE NULL END,
        v_row.content_hash,
        ARRAY[v_row.content_hash],
        CASE WHEN v_row.kind = 'tomorrow_changed'::svitlosk2.notification_kind THEN 1 ELSE 0 END,
        CASE WHEN v_row.kind = 'tomorrow_ready'::svitlosk2.notification_kind THEN v_now ELSE NULL END
      )
      ON CONFLICT (user_id, target_date) DO UPDATE SET
        baseline_hash = COALESCE(
          svitlosk2.tomorrow_follow_state.baseline_hash,
          CASE WHEN v_row.kind = 'tomorrow_ready'::svitlosk2.notification_kind THEN v_row.content_hash ELSE NULL END
        ),
        last_notified_hash = v_row.content_hash,
        notified_hashes = (
          SELECT COALESCE(pg_catalog.array_agg(h), '{}'::text[])
          FROM (
            SELECT h
            FROM (
              SELECT u.h, u.ord
              FROM pg_catalog.unnest(
                CASE
                  WHEN v_row.content_hash = ANY(svitlosk2.tomorrow_follow_state.notified_hashes)
                    THEN svitlosk2.tomorrow_follow_state.notified_hashes
                  ELSE svitlosk2.tomorrow_follow_state.notified_hashes || v_row.content_hash
                END
              ) WITH ORDINALITY AS u(h, ord)
              ORDER BY u.ord DESC
              LIMIT 16
            ) recent
            ORDER BY recent.ord ASC
          ) kept
        ),
        changes_sent = CASE
          WHEN v_row.kind = 'tomorrow_changed'::svitlosk2.notification_kind
            THEN LEAST(5, svitlosk2.tomorrow_follow_state.changes_sent + 1)::smallint
          ELSE svitlosk2.tomorrow_follow_state.changes_sent
        END,
        ready_sent_at = COALESCE(
          svitlosk2.tomorrow_follow_state.ready_sent_at,
          CASE WHEN v_row.kind = 'tomorrow_ready'::svitlosk2.notification_kind THEN v_now ELSE NULL END
        );
    END IF;
  ELSIF p_final_status = 'skipped' THEN
    UPDATE svitlosk2.notification_queue
    SET status = 'skipped'::svitlosk2.notification_status,
        skip_reason = COALESCE(p_skip_reason, 'ineligible')::svitlosk2.skip_reason,
        next_attempt_at = NULL,
        claimed_at = NULL,
        claim_token = NULL
    WHERE id = p_queue_id;
  ELSIF p_final_status = 'failed' THEN
    UPDATE svitlosk2.notification_queue
    SET status = 'failed'::svitlosk2.notification_status,
        skip_reason = NULL,
        attempts = GREATEST(attempts, COALESCE(p_attempts, attempts + 1))::smallint,
        next_attempt_at = NULL,
        claimed_at = NULL,
        claim_token = NULL
    WHERE id = p_queue_id;
  ELSE
    -- Return to pending for retry or pause recovery.
    UPDATE svitlosk2.notification_queue
    SET status = 'pending'::svitlosk2.notification_status,
        skip_reason = NULL,
        attempts = GREATEST(attempts, COALESCE(p_attempts, attempts))::smallint,
        next_attempt_at = p_next_attempt_at,
        claimed_at = NULL,
        claim_token = NULL
    WHERE id = p_queue_id;
  END IF;

  RETURN pg_catalog.jsonb_build_object('updated', true, 'status', p_final_status);
END;
$$;

-- Invokes dispatch-due Edge Function only when sending is NOT paused and work exists (0 idle calls).
CREATE OR REPLACE FUNCTION svitlosk2.dispatch_tick()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings svitlosk2.app_settings%ROWTYPE;
  v_has_due boolean;
  v_supabase_url text;
  v_secret text;
BEGIN
  SELECT * INTO v_settings FROM svitlosk2.app_settings s WHERE s.id = true;
  IF v_settings.sending_paused THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM svitlosk2.notification_queue q
    WHERE (
      q.status = 'pending'::svitlosk2.notification_status
      AND q.planned_send_at <= pg_catalog.now()
      AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= pg_catalog.now())
    ) OR (
      q.status = 'claimed'::svitlosk2.notification_status
      AND q.claimed_at < pg_catalog.now() - interval '2 minutes'
    )
  ) INTO v_has_due;

  IF NOT v_has_due THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO v_supabase_url
  FROM vault.decrypted_secrets WHERE name = 'svitlosk2_supabase_url' LIMIT 1;
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets WHERE name = 'svitlosk2_dispatch_secret' LIMIT 1;

  IF v_supabase_url IS NULL OR v_secret IS NULL THEN
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := pg_catalog.rtrim(v_supabase_url, '/') || '/functions/v1/dispatch-due',
    headers := pg_catalog.jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dispatch-secret', v_secret
    ),
    body := pg_catalog.jsonb_build_object('batchSize', v_settings.dispatch_batch_size),
    timeout_milliseconds := 5000
  );
END;
$$;

-- Queues inactivity_warning (14 days before 12-month auto-deletion, admins excluded).
CREATE OR REPLACE FUNCTION svitlosk2.sweep_inactive(p_now timestamptz DEFAULT pg_catalog.now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rec record;
  v_last_act timestamptz;
  v_deletion_at timestamptz;
  v_send_at timestamptz;
  v_warned integer := 0;
BEGIN
  FOR v_rec IN
    SELECT p.user_id, p.inactivity_warned_for
    FROM svitlosk2.profiles p
    WHERE p.role <> 'admin'::svitlosk2.user_role
      AND p.status = 'active'::svitlosk2.profile_status
  LOOP
    v_last_act := svitlosk2.last_activity(v_rec.user_id);
    IF v_last_act <= '-infinity'::timestamptz THEN
      CONTINUE;
    END IF;

    v_deletion_at := v_last_act + interval '12 months';
    IF v_deletion_at - interval '14 days' <= p_now
       AND v_deletion_at > p_now
       AND v_rec.inactivity_warned_for IS DISTINCT FROM v_deletion_at::date THEN

      v_send_at := GREATEST(
        p_now,
        ((svitlosk2._kyiv_date(p_now)::timestamp + time '10:00:00') AT TIME ZONE 'Europe/Kyiv')
      );

      UPDATE svitlosk2.profiles
      SET inactivity_warned_at = p_now,
          inactivity_warned_for = v_deletion_at::date
      WHERE user_id = v_rec.user_id;

      IF EXISTS (
        SELECT 1 FROM svitlosk2.push_subscriptions s
        WHERE s.user_id = v_rec.user_id AND s.revoked_at IS NULL AND s.failed_count < 5
      ) THEN
        INSERT INTO svitlosk2.notification_queue (
          user_id, kind, dedupe_key, planned_send_at, status, payload
        )
        VALUES (
          v_rec.user_id,
          'inactivity_warning'::svitlosk2.notification_kind,
          'inact:' || v_rec.user_id::text || ':' || v_deletion_at::date::text,
          v_send_at,
          'pending'::svitlosk2.notification_status,
          pg_catalog.jsonb_build_object(
            'v', 1,
            'kind', 'inactivity_warning',
            'title', 'Збережіть акаунт SvitloSk',
            'body', 'Скоро акаунт буде видалено через тривалу неактивність. Відкрийте застосунок, щоб залишити його',
            'url', '/?view=account',
            'tag', 'svitlosk:inactivity'
          )
        )
        ON CONFLICT (dedupe_key) DO NOTHING;
      END IF;

      v_warned := v_warned + 1;
    END IF;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object('warned', v_warned);
END;
$$;

-- Lists Auth user IDs eligible for automatic deletion by `account-cleanup` (never admins).
CREATE OR REPLACE FUNCTION svitlosk2.service_due_account_deletions(
  p_now timestamptz DEFAULT pg_catalog.now(),
  p_include_empty_auth boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(pg_catalog.jsonb_agg(item), '[]'::jsonb)
  FROM (
    SELECT pg_catalog.jsonb_build_object(
      'userId', p.user_id,
      'reason', 'inactivity_12m'
    ) AS item
    FROM svitlosk2.profiles p
    WHERE p.role <> 'admin'::svitlosk2.user_role
      AND svitlosk2.last_activity(p.user_id) > '-infinity'::timestamptz
      AND svitlosk2.last_activity(p.user_id) + interval '12 months' <= p_now
    UNION ALL
    SELECT pg_catalog.jsonb_build_object(
      'userId', u.id,
      'reason', 'empty_auth_24h'
    ) AS item
    FROM auth.users u
    LEFT JOIN svitlosk2.profiles p ON p.user_id = u.id
    WHERE p_include_empty_auth = true
      AND p.user_id IS NULL
      AND u.created_at < p_now - interval '24 hours'
  ) due;
$$;

-- Retention cleanup to stay well inside Supabase Free 500 MB DB quota.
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
BEGIN
  DELETE FROM svitlosk2.delivery_log WHERE sent_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_delivery = ROW_COUNT;

  DELETE FROM svitlosk2.notification_queue
  WHERE status <> 'pending'::svitlosk2.notification_status
    AND updated_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_queue = ROW_COUNT;

  DELETE FROM svitlosk2.ingest_log WHERE received_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_ingest = ROW_COUNT;

  DELETE FROM svitlosk2.outage_blocks WHERE ends_at < p_now - interval '7 days';
  GET DIAGNOSTICS v_blocks = ROW_COUNT;

  DELETE FROM svitlosk2.schedule_datasets
  WHERE is_current = false AND received_at < p_now - interval '14 days';
  GET DIAGNOSTICS v_snapshots = ROW_COUNT;

  DELETE FROM svitlosk2.tomorrow_follow_state
  WHERE target_date < svitlosk2._kyiv_date(p_now) - 3;
  GET DIAGNOSTICS v_tmr = ROW_COUNT;

  DELETE FROM svitlosk2.rate_limit_events WHERE occurred_at < p_now - interval '2 days';
  GET DIAGNOSTICS v_rate = ROW_COUNT;

  DELETE FROM svitlosk2.push_subscriptions
  WHERE user_id IS NULL AND detached_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_detached = ROW_COUNT;

  DELETE FROM svitlosk2.push_subscriptions
  WHERE revoked_at IS NOT NULL AND revoked_at < p_now - interval '90 days';
  GET DIAGNOSTICS v_revoked = ROW_COUNT;

  DELETE FROM svitlosk2.audit_log WHERE created_at < p_now - interval '365 days';
  DELETE FROM svitlosk2.feedback
  WHERE status = 'closed'::svitlosk2.feedback_status
    AND COALESCE(status_changed_at, updated_at) < p_now - interval '180 days';

  RETURN pg_catalog.jsonb_build_object(
    'deliveryLog', v_delivery,
    'notificationQueue', v_queue,
    'ingestLog', v_ingest,
    'outageBlocks', v_blocks,
    'scheduleSnapshots', v_snapshots,
    'tomorrowState', v_tmr,
    'rateLimitEvents', v_rate,
    'detachedSubs', v_detached,
    'revokedSubs', v_revoked
  );
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.rollup_stats(p_now timestamptz DEFAULT pg_catalog.now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_day date := svitlosk2._kyiv_date(p_now) - 1;
  v_day_start timestamptz := svitlosk2._kyiv_midnight_utc(v_day);
  v_day_end timestamptz := svitlosk2._kyiv_midnight_utc(v_day + 1);
  v_metrics jsonb;
BEGIN
  v_metrics := pg_catalog.jsonb_build_object(
    'usersTotal', (SELECT count(*)::integer FROM svitlosk2.profiles),
    'activeSubscriptions', (
      SELECT count(*)::integer FROM svitlosk2.push_subscriptions
      WHERE user_id IS NOT NULL AND revoked_at IS NULL AND failed_count < 5
    ),
    'sent', (
      SELECT count(*)::integer FROM svitlosk2.notification_queue
      WHERE status = 'sent'::svitlosk2.notification_status
        AND sent_at >= v_day_start AND sent_at < v_day_end
    ),
    'failed', (
      SELECT count(*)::integer FROM svitlosk2.notification_queue
      WHERE status = 'failed'::svitlosk2.notification_status
        AND updated_at >= v_day_start AND updated_at < v_day_end
    ),
    'skipped', (
      SELECT count(*)::integer FROM svitlosk2.notification_queue
      WHERE status = 'skipped'::svitlosk2.notification_status
        AND updated_at >= v_day_start AND updated_at < v_day_end
    ),
    'feedbackNew', (
      SELECT count(*)::integer FROM svitlosk2.feedback
      WHERE created_at >= v_day_start AND created_at < v_day_end
    ),
    'dbSizeBytes', pg_catalog.pg_database_size(pg_catalog.current_database())
  );

  INSERT INTO svitlosk2.daily_stats (day, metrics)
  VALUES (v_day, v_metrics)
  ON CONFLICT (day) DO UPDATE SET metrics = EXCLUDED.metrics;

  RETURN pg_catalog.jsonb_build_object('day', v_day, 'metrics', v_metrics);
END;
$$;

-- Invokes account-cleanup Edge Function using secret from Supabase Vault.
CREATE OR REPLACE FUNCTION svitlosk2.invoke_account_cleanup()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_supabase_url text;
  v_secret text;
BEGIN
  SELECT decrypted_secret INTO v_supabase_url
  FROM vault.decrypted_secrets WHERE name = 'svitlosk2_supabase_url' LIMIT 1;
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets WHERE name = 'svitlosk2_cleanup_secret' LIMIT 1;

  IF v_supabase_url IS NULL OR v_secret IS NULL THEN
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := pg_catalog.rtrim(v_supabase_url, '/') || '/functions/v1/account-cleanup',
    headers := pg_catalog.jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cleanup-secret', v_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 10000
  );
END;
$$;

-- Strict privileges: service_role ONLY for all notification engine functions.
REVOKE ALL ON FUNCTION svitlosk2._kyiv_date(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2._kyiv_time(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2._kyiv_midnight_utc(date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2._is_quiet_at(timestamptz, time, time) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2._format_kyiv_hhmm(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2._format_end_hhmm(timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.ingest_schedule(text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.replace_outage_blocks(date[], jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.reconcile_notifications(timestamptz, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.claim_due(integer, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.record_dispatch_result(uuid, uuid, text, text, timestamptz, integer, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.dispatch_tick() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.sweep_inactive(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.service_due_account_deletions(timestamptz, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.purge_old(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.rollup_stats(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION svitlosk2.invoke_account_cleanup() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION svitlosk2.ingest_schedule(text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.replace_outage_blocks(date[], jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.reconcile_notifications(timestamptz, text) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.claim_due(integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.record_dispatch_result(uuid, uuid, text, text, timestamptz, integer, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.dispatch_tick() TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.sweep_inactive(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.service_due_account_deletions(timestamptz, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.purge_old(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.rollup_stats(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION svitlosk2.invoke_account_cleanup() TO service_role;
