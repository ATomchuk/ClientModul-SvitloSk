-- 0002_config_dictionaries.sql
-- System settings singleton and reference dictionaries (subqueues, lead_options).

CREATE TABLE IF NOT EXISTS svitlosk2.app_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  consent_version text NOT NULL DEFAULT '2026-12-29' CHECK (char_length(btrim(consent_version)) BETWEEN 1 AND 40),
  sending_paused boolean NOT NULL DEFAULT false,
  paused_at timestamptz NULL,
  paused_reason text NULL CHECK (paused_reason IS NULL OR char_length(paused_reason) <= 200),
  paused_by uuid NULL,
  max_locations smallint NOT NULL DEFAULT 2 CHECK (max_locations BETWEEN 1 AND 10),
  tolerance_minutes smallint NOT NULL DEFAULT 3 CHECK (tolerance_minutes BETWEEN 1 AND 15),
  dispatch_batch_size smallint NOT NULL DEFAULT 100 CHECK (dispatch_batch_size BETWEEN 1 AND 500),
  dispatch_max_parallel smallint NOT NULL DEFAULT 2 CHECK (dispatch_max_parallel BETWEEN 1 AND 10),
  dispatch_deadline_ms integer NOT NULL DEFAULT 120000 CHECK (dispatch_deadline_ms BETWEEN 5000 AND 145000),
  reconcile_interval_seconds integer NOT NULL DEFAULT 60 CHECK (reconcile_interval_seconds BETWEEN 30 AND 3600),
  tomorrow_window_start time NOT NULL DEFAULT '18:00:00',
  tomorrow_window_end time NOT NULL DEFAULT '24:00:00',
  tomorrow_debounce_seconds smallint NOT NULL DEFAULT 180 CHECK (tomorrow_debounce_seconds BETWEEN 0 AND 1800),
  tomorrow_max_changes smallint NOT NULL DEFAULT 5 CHECK (tomorrow_max_changes BETWEEN 1 AND 20),
  rate_limits jsonb NOT NULL DEFAULT '{
    "location_write": {"limit": 30, "windowSeconds": 3600},
    "feedback": {"limit": 5, "windowSeconds": 86400},
    "test_push_cooldown": {"limit": 1, "windowSeconds": 300},
    "test_push_hourly": {"limit": 10, "windowSeconds": 3600},
    "subscription_register": {"limit": 60, "windowSeconds": 3600},
    "consent": {"limit": 10, "windowSeconds": 3600},
    "stay_confirm": {"limit": 30, "windowSeconds": 3600},
    "ingest": {"limit": 120, "windowSeconds": 60}
  }'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_app_settings_updated_at ON svitlosk2.app_settings;
CREATE TRIGGER trg_app_settings_updated_at
  BEFORE UPDATE ON svitlosk2.app_settings
  FOR EACH ROW EXECUTE FUNCTION svitlosk2.set_updated_at();

CREATE TABLE IF NOT EXISTS svitlosk2.subqueues (
  code text PRIMARY KEY CHECK (code ~ '^\d+\.\d+$'),
  queue_no smallint NOT NULL CHECK (queue_no >= 1),
  sort_order smallint NOT NULL,
  is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS svitlosk2.lead_options (
  minutes smallint PRIMARY KEY CHECK (minutes > 0 AND minutes <= 120),
  is_enabled boolean NOT NULL DEFAULT true,
  sort_order smallint NOT NULL
);
