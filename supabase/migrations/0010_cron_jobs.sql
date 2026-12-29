-- 0010_cron_jobs.sql
-- Idempotent pg_cron schedules for svitlosk2 notification engine & maintenance.
-- Note: dispatch_tick and invoke_account_cleanup do nothing until Vault secrets
-- (`svitlosk2_supabase_url`, `svitlosk2_dispatch_secret`, `svitlosk2_cleanup_secret`) are created.

DO $$
DECLARE
  v_name text;
  v_job_id bigint;
BEGIN
  FOREACH v_name IN ARRAY ARRAY[
    'svitlosk2_dispatch_tick',
    'svitlosk2_reconcile',
    'svitlosk2_sweep_inactive',
    'svitlosk2_account_cleanup',
    'svitlosk2_purge_old',
    'svitlosk2_rollup_stats'
  ]
  LOOP
    SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = v_name LIMIT 1;
    IF v_job_id IS NOT NULL THEN
      PERFORM cron.unschedule(v_job_id);
    END IF;
  END LOOP;
END;
$$;

-- Every 30 seconds: triggers dispatch-due only when unpaused and due items exist.
SELECT cron.schedule(
  'svitlosk2_dispatch_tick',
  '30 seconds',
  $$SELECT svitlosk2.dispatch_tick();$$
);

-- Every 5 minutes: safety-net reconciliation.
SELECT cron.schedule(
  'svitlosk2_reconcile',
  '*/5 * * * *',
  $$SELECT svitlosk2.reconcile_notifications(pg_catalog.now(), 'cron');$$
);

-- Daily 22:15 UTC (~00:15/01:15 Kyiv): queue inactivity warnings for 12-month cycle.
SELECT cron.schedule(
  'svitlosk2_sweep_inactive',
  '15 22 * * *',
  $$SELECT svitlosk2.sweep_inactive();$$
);

-- Daily 22:30 UTC (~00:30/01:30 Kyiv): trigger account-cleanup Edge Function.
SELECT cron.schedule(
  'svitlosk2_account_cleanup',
  '30 22 * * *',
  $$SELECT svitlosk2.invoke_account_cleanup();$$
);

-- Daily 01:15 UTC (~03:15/04:15 Kyiv): purge expired logs/queue rows to stay in Free tier.
SELECT cron.schedule(
  'svitlosk2_purge_old',
  '15 1 * * *',
  $$SELECT svitlosk2.purge_old();$$
);

-- Daily 22:35 UTC (~00:35/01:35 Kyiv): aggregate previous day's metrics into daily_stats.
SELECT cron.schedule(
  'svitlosk2_rollup_stats',
  '35 22 * * *',
  $$SELECT svitlosk2.rollup_stats();$$
);
