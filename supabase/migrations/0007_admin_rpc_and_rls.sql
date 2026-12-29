-- 0007_admin_rpc_and_rls.sql
-- Admin RPCs (guarded by is_admin()), strict grants/revokes, and RLS defense-in-depth.

CREATE OR REPLACE FUNCTION svitlosk2.admin_get_system_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'sendingPaused', (SELECT s.sending_paused FROM svitlosk2.app_settings s WHERE s.id = true),
    'pausedAt', (SELECT s.paused_at FROM svitlosk2.app_settings s WHERE s.id = true),
    'pausedReason', (SELECT s.paused_reason FROM svitlosk2.app_settings s WHERE s.id = true),
    'usersTotal', (SELECT count(*)::integer FROM svitlosk2.profiles),
    'activeSubscriptions', (
      SELECT count(*)::integer FROM svitlosk2.push_subscriptions
      WHERE user_id IS NOT NULL AND revoked_at IS NULL AND failed_count < 5
    ),
    'revokedLast24h', (
      SELECT count(*)::integer FROM svitlosk2.push_subscriptions
      WHERE revoked_at >= pg_catalog.now() - interval '24 hours'
    ),
    'openFeedback', (SELECT count(*)::integer FROM svitlosk2.feedback WHERE status = 'new'::svitlosk2.feedback_status),
    'dbSizeBytes', pg_catalog.pg_database_size(pg_catalog.current_database()),
    'lastIngestAt', (
      SELECT max(i.received_at) FROM svitlosk2.ingest_log i
      WHERE i.result IN ('accepted', 'accepted_revision')
    ),
    'queueCounts', pg_catalog.coalesce(
      (
        SELECT pg_catalog.jsonb_object_agg(status::text, cnt)
        FROM (
          SELECT q.status, count(*)::integer AS cnt
          FROM svitlosk2.notification_queue q
          WHERE q.created_at >= pg_catalog.now() - interval '24 hours'
          GROUP BY q.status
        ) t
      ),
      '{}'::jsonb
    )
  );
END;
$$;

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
  v_limit integer := LEAST(GREATEST(pg_catalog.coalesce(p_limit, 25), 1), 50);
  v_items jsonb;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.coalesce(pg_catalog.jsonb_agg(row_data), '[]'::jsonb)
  INTO v_items
  FROM (
    SELECT pg_catalog.jsonb_build_object(
      'userId', p.user_id,
      'email', pg_catalog.coalesce(u.email, ''),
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
      AND (p_cursor IS NULL OR p.created_at < p_cursor)
    ORDER BY
      CASE WHEN p_sort = 'created_asc' THEN p.created_at END ASC,
      CASE WHEN p_sort = 'last_login_desc' THEN u.last_sign_in_at END DESC NULLS LAST,
      p.created_at DESC
    LIMIT v_limit
  ) sub;

  RETURN pg_catalog.jsonb_build_object('items', v_items);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.admin_get_user(p_user_id uuid)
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
    'userId', p.user_id,
    'email', pg_catalog.coalesce(u.email, ''),
    'role', p.role,
    'status', p.status,
    'consentVersion', p.consent_version,
    'consentAt', p.consent_at,
    'lastSignInAt', u.last_sign_in_at,
    'stayConfirmedAt', p.stay_confirmed_at,
    'tomorrowNotify', p.tomorrow_notify,
    'createdAt', p.created_at,
    'locations', pg_catalog.coalesce(
      (SELECT pg_catalog.jsonb_agg(svitlosk2._format_location(l) ORDER BY l.created_at)
       FROM svitlosk2.locations l WHERE l.user_id = p.user_id),
      '[]'::jsonb
    ),
    -- Never expose endpoint, p256dh, or auth keys even to admins.
    'subscriptions', pg_catalog.coalesce(
      (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
         'id', s.id,
         'platform', s.platform,
         'userAgent', s.user_agent,
         'failedCount', s.failed_count,
         'lastSeenAt', s.last_seen_at,
         'lastSuccessAt', s.last_success_at,
         'revokedAt', s.revoked_at
       ) ORDER BY s.created_at DESC)
       FROM svitlosk2.push_subscriptions s WHERE s.user_id = p.user_id),
      '[]'::jsonb
    )
  )
  INTO v_result
  FROM svitlosk2.profiles p
  JOIN auth.users u ON u.id = p.user_id
  WHERE p.user_id = p_user_id;

  IF v_result IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_result;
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
  v_limit integer := LEAST(GREATEST(pg_catalog.coalesce(p_limit, 25), 1), 50);
  v_items jsonb;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.coalesce(pg_catalog.jsonb_agg(row_data), '[]'::jsonb)
  INTO v_items
  FROM (
    SELECT pg_catalog.jsonb_build_object(
      'id', f.id,
      'userId', f.user_id,
      'category', f.category,
      'preview', pg_catalog.left(f.text, 100),
      'text', f.text,
      'status', f.status,
      'createdAt', f.created_at,
      'statusChangedAt', f.status_changed_at
    ) AS row_data
    FROM svitlosk2.feedback f
    WHERE (p_status IS NULL OR f.status::text = p_status)
      AND (p_cursor IS NULL OR f.created_at < p_cursor)
    ORDER BY f.created_at DESC
    LIMIT v_limit
  ) sub;

  RETURN pg_catalog.jsonb_build_object('items', v_items);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.admin_update_feedback_status(p_id uuid, p_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated integer;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('new', 'read', 'closed') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR' USING ERRCODE = 'P0001', DETAIL = '{"field":"status"}'::text;
  END IF;

  UPDATE svitlosk2.feedback
  SET status = p_status::svitlosk2.feedback_status,
      status_changed_at = pg_catalog.now()
  WHERE id = p_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO svitlosk2.audit_log (actor_id, actor_role, action, meta)
  VALUES (
    auth.uid(),
    'admin',
    'feedback.status',
    pg_catalog.jsonb_build_object('feedbackId', p_id, 'status', p_status)
  );

  RETURN pg_catalog.jsonb_build_object('updated', true);
END;
$$;

CREATE OR REPLACE FUNCTION svitlosk2.admin_list_recent_events(p_limit integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(pg_catalog.coalesce(p_limit, 50), 1), 50);
  v_items jsonb;
BEGIN
  IF NOT svitlosk2.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.coalesce(pg_catalog.jsonb_agg(ev), '[]'::jsonb)
  INTO v_items
  FROM (
    SELECT * FROM (
      SELECT pg_catalog.jsonb_build_object(
        'source', 'audit',
        'action', a.action,
        'actorRole', a.actor_role,
        'targetUserId', a.target_user_id,
        'meta', a.meta,
        'at', a.created_at
      ) AS ev, a.created_at AS sort_at
      FROM svitlosk2.audit_log a
      UNION ALL
      SELECT pg_catalog.jsonb_build_object(
        'source', 'ingest',
        'action', i.result,
        'key', i.key,
        'date', i.date,
        'revision', i.revision,
        'httpStatus', i.http_status,
        'message', i.message,
        'at', i.received_at
      ) AS ev, i.received_at AS sort_at
      FROM svitlosk2.ingest_log i
    ) combined
    ORDER BY combined.sort_at DESC
    LIMIT v_limit
  ) sub;

  RETURN pg_catalog.jsonb_build_object('items', v_items);
END;
$$;

-- Strict privileges: revoke direct table/sequence/function access from clients.
GRANT USAGE ON SCHEMA svitlosk2 TO anon, authenticated, service_role;

REVOKE ALL ON ALL TABLES IN SCHEMA svitlosk2 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA svitlosk2 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA svitlosk2 FROM PUBLIC, anon, authenticated;

GRANT ALL ON ALL TABLES IN SCHEMA svitlosk2 TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA svitlosk2 TO service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA svitlosk2 TO service_role;

-- Public read-only RPCs
GRANT EXECUTE ON FUNCTION svitlosk2.get_public_config() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.list_subqueues() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.get_lead_options() TO anon, authenticated;

-- Authenticated user RPCs
GRANT EXECUTE ON FUNCTION svitlosk2.get_access_snapshot() TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.accept_consent(text) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.get_profile() TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.update_profile(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.list_locations() TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.create_location(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.update_location(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.delete_location(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.get_push_state(text) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.register_subscription(jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.detach_subscription(text) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.confirm_stay() TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.submit_feedback(text, text) TO authenticated;

-- Admin RPCs (checked inside via svitlosk2.is_admin())
GRANT EXECUTE ON FUNCTION svitlosk2.admin_get_system_status() TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.admin_list_users(text, text, text, timestamptz, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.admin_get_user(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.admin_list_feedback(text, timestamptz, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.admin_update_feedback_status(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION svitlosk2.admin_list_recent_events(integer) TO authenticated;

-- Enable RLS on all 18 tables as defense-in-depth.
ALTER TABLE svitlosk2.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.subqueues ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.lead_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.consent_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.schedule_datasets ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.outage_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.ingest_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.notification_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.delivery_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.tomorrow_follow_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.rate_limit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.daily_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE svitlosk2.page_hits_daily ENABLE ROW LEVEL SECURITY;

-- Owner-row SELECT policies on personal tables (second line of defense).
DROP POLICY IF EXISTS profiles_select_own ON svitlosk2.profiles;
CREATE POLICY profiles_select_own ON svitlosk2.profiles FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS consent_log_select_own ON svitlosk2.consent_log;
CREATE POLICY consent_log_select_own ON svitlosk2.consent_log FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS locations_select_own ON svitlosk2.locations;
CREATE POLICY locations_select_own ON svitlosk2.locations FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS push_subscriptions_select_own ON svitlosk2.push_subscriptions;
CREATE POLICY push_subscriptions_select_own ON svitlosk2.push_subscriptions FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS notification_queue_select_own ON svitlosk2.notification_queue;
CREATE POLICY notification_queue_select_own ON svitlosk2.notification_queue FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS tomorrow_follow_state_select_own ON svitlosk2.tomorrow_follow_state;
CREATE POLICY tomorrow_follow_state_select_own ON svitlosk2.tomorrow_follow_state FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS feedback_select_own ON svitlosk2.feedback;
CREATE POLICY feedback_select_own ON svitlosk2.feedback FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS rate_limit_events_select_own ON svitlosk2.rate_limit_events;
CREATE POLICY rate_limit_events_select_own ON svitlosk2.rate_limit_events FOR SELECT TO authenticated USING (user_id = auth.uid());
