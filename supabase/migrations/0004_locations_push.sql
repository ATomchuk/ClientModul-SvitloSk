-- 0004_locations_push.sql
-- User locations (max 2 enforced transactionally in RPC) and Web Push subscriptions.

CREATE TABLE IF NOT EXISTS svitlosk2.locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES svitlosk2.profiles(user_id) ON DELETE CASCADE,
  name text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 30
    AND name !~ '[\x00-\x1F\x7F]'
  ),
  subqueue text NOT NULL REFERENCES svitlosk2.subqueues(code),
  lead_minutes smallint NOT NULL REFERENCES svitlosk2.lead_options(minutes),
  is_active boolean NOT NULL DEFAULT true,
  quiet_from time NULL,
  quiet_to time NULL,
  client_request_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT locations_user_subqueue_key UNIQUE (user_id, subqueue),
  CONSTRAINT locations_quiet_pair_check CHECK ((quiet_from IS NULL) = (quiet_to IS NULL)),
  CONSTRAINT locations_quiet_distinct_check CHECK (quiet_from IS NULL OR quiet_from <> quiet_to)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_locations_user_client_request
  ON svitlosk2.locations (user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_locations_user_id ON svitlosk2.locations (user_id);

DROP TRIGGER IF EXISTS trg_locations_updated_at ON svitlosk2.locations;
CREATE TRIGGER trg_locations_updated_at
  BEFORE UPDATE ON svitlosk2.locations
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.set_updated_at();

CREATE TABLE IF NOT EXISTS svitlosk2.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NULL REFERENCES svitlosk2.profiles(user_id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE CHECK (
    pg_catalog.char_length(endpoint) BETWEEN 10 AND 2048
    AND endpoint ~ '^https://'
  ),
  p256dh text NOT NULL CHECK (pg_catalog.char_length(p256dh) BETWEEN 16 AND 512),
  auth text NOT NULL CHECK (pg_catalog.char_length(auth) BETWEEN 8 AND 256),
  origin text NOT NULL CHECK (pg_catalog.char_length(origin) BETWEEN 8 AND 256),
  platform text NOT NULL CHECK (platform IN ('android', 'ios', 'desktop', 'other')),
  user_agent text NULL CHECK (user_agent IS NULL OR pg_catalog.char_length(user_agent) <= 512),
  failed_count smallint NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NULL,
  last_success_at timestamptz NULL,
  detached_at timestamptz NULL,
  revoked_at timestamptz NULL,
  revoked_reason text NULL CHECK (
    revoked_reason IS NULL OR revoked_reason IN ('gone', 'detached', 'consent', 'blocked', 'deletion')
  )
);

CREATE INDEX IF NOT EXISTS idx_push_subs_active_user
  ON svitlosk2.push_subscriptions (user_id)
  WHERE user_id IS NOT NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_push_subs_detached_at
  ON svitlosk2.push_subscriptions (detached_at)
  WHERE user_id IS NULL;
