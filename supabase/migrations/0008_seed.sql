-- 0008_seed.sql
-- Idempotent seed of app_settings, 12 subqueues (1.1..6.2), and lead_options (10, 15, 20).

INSERT INTO svitlosk2.app_settings (id, schema_version, consent_version)
VALUES (true, 1, '2026-12-29')
ON CONFLICT (id) DO NOTHING;

INSERT INTO svitlosk2.subqueues (code, queue_no, sort_order, is_active) VALUES
  ('1.1', 1, 1, true),
  ('1.2', 1, 2, true),
  ('2.1', 2, 3, true),
  ('2.2', 2, 4, true),
  ('3.1', 3, 5, true),
  ('3.2', 3, 6, true),
  ('4.1', 4, 7, true),
  ('4.2', 4, 8, true),
  ('5.1', 5, 9, true),
  ('5.2', 5, 10, true),
  ('6.1', 6, 11, true),
  ('6.2', 6, 12, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO svitlosk2.lead_options (minutes, is_enabled, sort_order) VALUES
  (10, true, 1),
  (15, true, 2),
  (20, true, 3)
ON CONFLICT (minutes) DO NOTHING;
