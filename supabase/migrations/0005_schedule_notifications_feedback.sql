-- 0005_schedule_notifications_feedback.sql
-- Schedule snapshots, outage blocks, notification queue, delivery log,
-- tomorrow follow state, feedback, rate limits, audit log, and stats.

CREATE TABLE IF NOT EXISTS svitlosk2.schedule_datasets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  date date NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  status svitlosk2.dataset_status NOT NULL,
  content_hash text NOT NULL,
  normalized jsonb NOT NULL,
  source_meta jsonb NULL,
  is_current boolean NOT NULL DEFAULT true,
  received_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz NULL,
  CONSTRAINT schedule_datasets_date_revision_key UNIQUE (date, revision)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_datasets_current_date
  ON svitlosk2.schedule_datasets (date)
  WHERE is_current;

CREATE INDEX IF NOT EXISTS idx_schedule_datasets_received_at
  ON svitlosk2.schedule_datasets (received_at);

CREATE TABLE IF NOT EXISTS svitlosk2.outage_blocks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subqueue text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  start_date date NOT NULL,
  merged_across_midnight boolean NOT NULL DEFAULT false,
  provisional_end boolean NOT NULL DEFAULT false,
  rebuilt_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outage_blocks_range_check CHECK (starts_at < ends_at),
  CONSTRAINT outage_blocks_subqueue_starts_key UNIQUE (subqueue, starts_at)
);

CREATE INDEX IF NOT EXISTS idx_outage_blocks_ends_at ON svitlosk2.outage_blocks (ends_at);
CREATE INDEX IF NOT EXISTS idx_outage_blocks_start_date ON svitlosk2.outage_blocks (start_date);

CREATE TABLE IF NOT EXISTS svitlosk2.ingest_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NULL,
  run_id text NULL,
  key text NULL,
  date date NULL,
  revision integer NULL,
  content_hash text NULL,
  result text NOT NULL CHECK (
    result IN ('accepted', 'accepted_revision', 'duplicate', 'ignored_stale', 'rejected', 'error')
  ),
  http_status smallint NULL,
  message text NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ingest_log_received_at ON svitlosk2.ingest_log (received_at DESC);

CREATE TABLE IF NOT EXISTS svitlosk2.notification_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES svitlosk2.profiles(user_id) ON DELETE CASCADE,
  kind svitlosk2.notification_kind NOT NULL,
  location_id uuid NULL REFERENCES svitlosk2.locations(id) ON DELETE CASCADE,
  event_at timestamptz NULL,
  target_date date NULL,
  dedupe_key text NOT NULL UNIQUE,
  content_hash text NULL,
  planned_send_at timestamptz NOT NULL,
  status svitlosk2.notification_status NOT NULL DEFAULT 'pending',
  skip_reason svitlosk2.skip_reason NULL,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NULL,
  claimed_at timestamptz NULL,
  claim_token uuid NULL,
  sent_at timestamptz NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_queue_skip_reason_check CHECK (
    (status = 'skipped'::svitlosk2.notification_status) = (skip_reason IS NOT NULL)
  ),
  CONSTRAINT notification_queue_kind_fields_check CHECK (
    (
      kind IN ('off_warning'::svitlosk2.notification_kind, 'on_warning'::svitlosk2.notification_kind)
      AND location_id IS NOT NULL AND event_at IS NOT NULL AND target_date IS NULL
    )
    OR (
      kind IN ('tomorrow_ready'::svitlosk2.notification_kind, 'tomorrow_changed'::svitlosk2.notification_kind)
      AND target_date IS NOT NULL AND location_id IS NULL AND content_hash IS NOT NULL
    )
    OR (
      kind = 'inactivity_warning'::svitlosk2.notification_kind
      AND location_id IS NULL AND event_at IS NULL AND target_date IS NULL
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_queue_open_tomorrow_changed
  ON svitlosk2.notification_queue (user_id, target_date)
  WHERE kind = 'tomorrow_changed'::svitlosk2.notification_kind
    AND status IN ('pending'::svitlosk2.notification_status, 'claimed'::svitlosk2.notification_status);

CREATE INDEX IF NOT EXISTS idx_notification_queue_status_planned
  ON svitlosk2.notification_queue (status, planned_send_at);
CREATE INDEX IF NOT EXISTS idx_notification_queue_user_id ON svitlosk2.notification_queue (user_id);
CREATE INDEX IF NOT EXISTS idx_notification_queue_location_id ON svitlosk2.notification_queue (location_id);
CREATE INDEX IF NOT EXISTS idx_notification_queue_target_date ON svitlosk2.notification_queue (target_date);
CREATE INDEX IF NOT EXISTS idx_notification_queue_next_attempt
  ON svitlosk2.notification_queue (next_attempt_at)
  WHERE status = 'pending'::svitlosk2.notification_status;
CREATE INDEX IF NOT EXISTS idx_notification_queue_claimed_at
  ON svitlosk2.notification_queue (claimed_at)
  WHERE status = 'claimed'::svitlosk2.notification_status;

DROP TRIGGER IF EXISTS trg_notification_queue_updated_at ON svitlosk2.notification_queue;
CREATE TRIGGER trg_notification_queue_updated_at
  BEFORE UPDATE ON svitlosk2.notification_queue
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.set_updated_at();

CREATE OR REPLACE FUNCTION svitlosk2.guard_sent_queue()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.status = 'sent'::svitlosk2.notification_status THEN
    RAISE EXCEPTION 'SENT_RECORD_IMMUTABLE'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notification_queue_guard_sent ON svitlosk2.notification_queue;
CREATE TRIGGER trg_notification_queue_guard_sent
  BEFORE UPDATE ON svitlosk2.notification_queue
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.guard_sent_queue();

CREATE TABLE IF NOT EXISTS svitlosk2.delivery_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue_id uuid NOT NULL REFERENCES svitlosk2.notification_queue(id) ON DELETE CASCADE,
  subscription_id uuid NULL REFERENCES svitlosk2.push_subscriptions(id) ON DELETE SET NULL,
  attempt_no smallint NOT NULL CHECK (attempt_no >= 1),
  http_status smallint NULL,
  error_code text NULL CHECK (
    error_code IS NULL OR error_code IN ('network', 'timeout', 'gone', 'retryable', 'too_large', 'auth_error', 'other')
  ),
  sent_at timestamptz NOT NULL DEFAULT now(),
  latency_ms integer NULL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_delivery_log_queue_id ON svitlosk2.delivery_log (queue_id);
CREATE INDEX IF NOT EXISTS idx_delivery_log_sent_at ON svitlosk2.delivery_log (sent_at);
CREATE INDEX IF NOT EXISTS idx_delivery_log_subscription_id ON svitlosk2.delivery_log (subscription_id);

CREATE TABLE IF NOT EXISTS svitlosk2.tomorrow_follow_state (
  user_id uuid NOT NULL REFERENCES svitlosk2.profiles(user_id) ON DELETE CASCADE,
  target_date date NOT NULL,
  baseline_hash text NULL,
  last_notified_hash text NULL,
  notified_hashes text[] NOT NULL DEFAULT '{}'::text[],
  changes_sent smallint NOT NULL DEFAULT 0 CHECK (changes_sent BETWEEN 0 AND 5),
  last_revision_at timestamptz NULL,
  ready_sent_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, target_date)
);

CREATE INDEX IF NOT EXISTS idx_tomorrow_follow_state_target_date
  ON svitlosk2.tomorrow_follow_state (target_date);

DROP TRIGGER IF EXISTS trg_tomorrow_follow_state_updated_at ON svitlosk2.tomorrow_follow_state;
CREATE TRIGGER trg_tomorrow_follow_state_updated_at
  BEFORE UPDATE ON svitlosk2.tomorrow_follow_state
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.set_updated_at();

CREATE TABLE IF NOT EXISTS svitlosk2.feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES svitlosk2.profiles(user_id) ON DELETE CASCADE,
  category svitlosk2.feedback_category NOT NULL,
  text text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(text)) BETWEEN 1 AND 2000),
  status svitlosk2.feedback_status NOT NULL DEFAULT 'new',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  status_changed_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_status_created ON svitlosk2.feedback (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_user_created ON svitlosk2.feedback (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON svitlosk2.feedback (created_at);

DROP TRIGGER IF EXISTS trg_feedback_updated_at ON svitlosk2.feedback;
CREATE TRIGGER trg_feedback_updated_at
  BEFORE UPDATE ON svitlosk2.feedback
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.set_updated_at();

CREATE TABLE IF NOT EXISTS svitlosk2.rate_limit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES svitlosk2.profiles(user_id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (
    scope IN (
      'location_write',
      'feedback',
      'test_push',
      'subscription_register',
      'consent',
      'stay_confirm'
    )
  ),
  endpoint text NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_events_lookup
  ON svitlosk2.rate_limit_events (user_id, scope, occurred_at DESC);

CREATE TABLE IF NOT EXISTS svitlosk2.audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('admin', 'system', 'user')),
  action text NOT NULL,
  target_user_id uuid NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON svitlosk2.audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_target_user ON svitlosk2.audit_log (target_user_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON svitlosk2.audit_log (action);

CREATE TABLE IF NOT EXISTS svitlosk2.daily_stats (
  day date PRIMARY KEY,
  metrics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS svitlosk2.page_hits_daily (
  day date PRIMARY KEY,
  hits bigint NOT NULL DEFAULT 0 CHECK (hits >= 0)
);
