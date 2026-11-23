-- 0008_local_runtime.sql
-- Phase P4: local / offline inference for Gemma 4 and Custom AI (Passage 1 §4.4, §4.4.1, §10).
-- Two columns, no new table:
--
-- 1. ai_provider_settings.local_runtime (jsonb) — the admin-managed local-runtime configuration
--    of a provider: runtime, host, port, model identifier, model path, quantization, GPU/CPU mode,
--    context, local-inference enable, offline-mode, fallback model (Passage 1 §4.4.1's list).
--    It is provider-level configuration with a few model-shaped fields, and the table had no
--    structured place for it; one jsonb object (validated by the API, and constrained here to be an
--    object) keeps it next to the settings it belongs with instead of scattering it across
--    ai_models.config rows. NULL = nothing configured (the environment / defaults apply).
--
-- 2. ai_health_checks.transport — Passage 1 §10: GET /api/ai/gemma/health "reports both hosted
--    and local-runtime health ... backed by ai_health_checks". One provider now has two transports
--    whose histories must not be mixed on a monitoring dashboard, and the table had no way to say
--    which one a row describes. Existing rows keep NULL ("not recorded").
--
-- Idempotent; no BEGIN/COMMIT (runs inside a caller's transaction in the test suite).
--
-- ROLLBACK (manual; the project has no migration runner):
--   ALTER TABLE ai_provider_settings DROP CONSTRAINT IF EXISTS ai_provider_settings_local_runtime_object;
--   ALTER TABLE ai_provider_settings DROP COLUMN IF EXISTS local_runtime;
--   ALTER TABLE ai_health_checks DROP CONSTRAINT IF EXISTS ai_health_checks_transport_check;
--   ALTER TABLE ai_health_checks DROP COLUMN IF EXISTS transport;

ALTER TABLE ai_provider_settings ADD COLUMN IF NOT EXISTS local_runtime jsonb;
ALTER TABLE ai_health_checks ADD COLUMN IF NOT EXISTS transport text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_provider_settings_local_runtime_object') THEN
    ALTER TABLE ai_provider_settings ADD CONSTRAINT ai_provider_settings_local_runtime_object
      CHECK (local_runtime IS NULL OR jsonb_typeof(local_runtime) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_health_checks_transport_check') THEN
    ALTER TABLE ai_health_checks ADD CONSTRAINT ai_health_checks_transport_check
      CHECK (transport IS NULL OR transport IN ('hosted_api', 'local_model'));
  END IF;
END $$;
