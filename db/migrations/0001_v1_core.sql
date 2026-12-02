-- CheckoutGuard Phase 1 (v1.0-alpha) Core PostgreSQL Schema
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS monitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  cta_text TEXT,
  expected_price TEXT,
  expected_checkout_host TEXT,
  interval_minutes INTEGER NOT NULL DEFAULT 15 CHECK (interval_minutes BETWEEN 1 AND 10080),
  regions TEXT[] NOT NULL DEFAULT ARRAY['us-east'],
  webhook_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'pass', 'warn', 'fail')),
  last_score INTEGER,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id UUID REFERENCES monitors(id) ON DELETE CASCADE,
  target_url TEXT NOT NULL,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('manual', 'monitor', 'scheduled', 'flap_recheck')),
  job_status TEXT NOT NULL DEFAULT 'queued' CHECK (job_status IN ('queued', 'running', 'completed', 'failed')),
  region TEXT NOT NULL DEFAULT 'us-east',
  status TEXT CHECK (status IN ('pass', 'warn', 'fail')),
  score INTEGER,
  duration_ms INTEGER,
  checks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  console_errors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  network_failures_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  r2_desktop_key TEXT,
  r2_mobile_key TEXT,
  trace_key TEXT,
  share_slug TEXT NOT NULL UNIQUE,
  is_public BOOLEAN NOT NULL DEFAULT true,
  error_message TEXT,
  request_options_json JSONB,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
  webhook_url TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  http_status INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_runs_queue
  ON audit_runs (job_status, region, created_at ASC)
  WHERE job_status = 'queued';

CREATE INDEX IF NOT EXISTS idx_audit_runs_monitor_created
  ON audit_runs (monitor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_alert_deliveries_run_created
  ON alert_deliveries (run_id, created_at DESC);
