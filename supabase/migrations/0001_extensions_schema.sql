-- 0001_extensions_schema.sql
-- Schema svitlosk2, core extensions, enum types, and updated_at trigger helper.

CREATE SCHEMA IF NOT EXISTS svitlosk2;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'user_role' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.user_role AS ENUM ('user', 'admin');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'profile_status' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.profile_status AS ENUM ('active', 'blocked');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'notification_kind' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.notification_kind AS ENUM (
      'off_warning',
      'on_warning',
      'tomorrow_ready',
      'tomorrow_changed',
      'inactivity_warning'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'notification_status' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.notification_status AS ENUM ('pending', 'claimed', 'sent', 'skipped', 'failed');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'skip_reason' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.skip_reason AS ENUM (
      'late',
      'quiet',
      'paused',
      'ineligible',
      'schedule_changed',
      'window_closed',
      'limit'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'feedback_category' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.feedback_category AS ENUM ('bug', 'idea', 'other');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'feedback_status' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.feedback_status AS ENUM ('new', 'read', 'closed');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'dataset_status' AND n.nspname = 'svitlosk2') THEN
    CREATE TYPE svitlosk2.dataset_status AS ENUM ('waiting', 'initial', 'updated', 'canceled', 'expired');
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION svitlosk2.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;
