# 03 — Data Model (SQLite v0.1 -> Postgres v1.0 + RLS) & Full API Contract

> **Scope Note:** Sections 1 and 3 document the exact **Shipped in v0.1 Starter** schema and REST endpoints implemented in [src/server/db.ts](../src/server/db.ts) and [src/server/app.ts](../src/server/app.ts). Sections 2 and 4 specify the **Planned for v1.0+** Postgres schema, Row-Level Security policies, and async API extensions.

---

## 1. v0.1 SQLite Schema (Shipped)

CheckoutGuard `v0.1.0` uses Node.js `>=24` built-in `node:sqlite` (`DatabaseSync`) stored at `data/checkoutguard.db`. All schema initialization runs idempotently inside `createDatabase(dbPath)` in [src/server/db.ts](../src/server/db.ts).

### Exact v0.1 SQLite DDL

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS monitors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  cta_text TEXT,
  expected_price TEXT,
  expected_checkout_host TEXT,
  interval_minutes INTEGER NOT NULL DEFAULT 15,
  webhook_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  last_score INTEGER,
  last_run_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_runs (
  id TEXT PRIMARY KEY,
  monitor_id TEXT REFERENCES monitors(id) ON DELETE CASCADE,
  target_url TEXT NOT NULL,
  trigger_source TEXT NOT NULL,
  status TEXT NOT NULL,
  score INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  checks_json TEXT NOT NULL,
  console_errors_json TEXT NOT NULL,
  network_failures_json TEXT NOT NULL,
  desktop_screenshot TEXT,
  mobile_screenshot TEXT,
  share_slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
  webhook_url TEXT NOT NULL,
  status TEXT NOT NULL,
  http_status INTEGER,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_runs_monitor_created
  ON audit_runs(monitor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_alert_deliveries_run_created
  ON alert_deliveries(run_id, created_at DESC);
```

### v0.1 Entity Relationship Diagram

```mermaid
erDiagram
    monitors ||--o{ audit_runs : "has many (ON DELETE CASCADE)"
    audit_runs ||--o{ alert_deliveries : "triggers (ON DELETE CASCADE)"

    monitors {
        TEXT id PK
        TEXT name
        TEXT url
        TEXT cta_text
        TEXT expected_price
        TEXT expected_checkout_host
        INTEGER interval_minutes
        TEXT webhook_url
        TEXT status
        INTEGER last_score
        TEXT last_run_at
        TEXT created_at
    }

    audit_runs {
        TEXT id PK
        TEXT monitor_id FK
        TEXT target_url
        TEXT trigger_source
        TEXT status
        INTEGER score
        INTEGER duration_ms
        TEXT checks_json
        TEXT console_errors_json
        TEXT network_failures_json
        TEXT desktop_screenshot
        TEXT mobile_screenshot
        TEXT share_slug UK
        TEXT created_at
    }

    alert_deliveries {
        TEXT id PK
        TEXT run_id FK
        TEXT webhook_url
        TEXT status
        INTEGER http_status
        TEXT payload_json
        TEXT created_at
    }
```

**Notes on v0.1 Columns:**
- `monitors.status`: `"pending" | "pass" | "warn" | "fail"` (`MonitorStatus` in [src/shared/types.ts](../src/shared/types.ts)).
- `audit_runs.monitor_id`: `NULL` for ad-hoc instant audits (`trigger_source = "manual"`), set for `"monitor"` and `"scheduled"` runs.
- `audit_runs.share_slug`: 8-character URL-safe slug (`crypto.randomBytes(6).toString("base64url")`).
- `audit_runs.checks_json`, `console_errors_json`, `network_failures_json`: JSON-serialized arrays of `AuditCheck`, `ConsoleErrorEntry`, and `NetworkFailureEntry`.

---

## 2. Target v1.0+ Postgres Schema & Row-Level Security (Planned)

To support multi-tenant workspaces, horizontal worker pools (`FOR UPDATE SKIP LOCKED`), Cloudflare R2 artifacts, multi-channel alerting, payment webhook heartbeats, and multi-region/multi-step probes, v1.0 migrates to PostgreSQL 16+.

### Target Postgres DDL

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  plan_tier TEXT NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free', 'indie', 'team')),
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  owner_user_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE monitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  cta_text TEXT,
  expected_price TEXT,
  expected_checkout_host TEXT,
  interval_minutes INTEGER NOT NULL DEFAULT 15 CHECK (interval_minutes BETWEEN 1 AND 10080),
  regions TEXT[] NOT NULL DEFAULT ARRAY['us-east'],
  multi_step_recipe_json JSONB,
  webhook_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'pass', 'warn', 'fail')),
  last_score INTEGER,
  last_run_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  cooldown_minutes INTEGER NOT NULL DEFAULT 60,
  last_alerted_at TIMESTAMPTZ,
  paused BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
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
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE alert_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('slack', 'discord', 'telegram', 'email', 'webhook')),
  config_encrypted BYTEA NOT NULL,
  signing_secret_encrypted BYTEA,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE alert_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
  channel_id UUID REFERENCES alert_channels(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL DEFAULT 'incident_opened' CHECK (event_type IN ('incident_opened', 'incident_resolved')),
  webhook_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  http_status INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE billing_heartbeats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('stripe', 'razorpay', 'lemonsqueezy', 'paddle', 'dodo')),
  external_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  fulfillment_status TEXT NOT NULL CHECK (fulfillment_status IN ('ok', 'failed')),
  latency_ms INTEGER,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, provider, external_event_id)
);

CREATE INDEX idx_audit_runs_queue
  ON audit_runs (job_status, region, created_at ASC)
  WHERE job_status = 'queued';

CREATE INDEX idx_audit_runs_monitor_created
  ON audit_runs (monitor_id, created_at DESC);

CREATE INDEX idx_monitors_workspace
  ON monitors (workspace_id, created_at DESC);

CREATE INDEX idx_billing_heartbeats_ws_time
  ON billing_heartbeats (workspace_id, provider, received_at DESC);
```

### Target v1.0+ Entity Relationship Diagram

```mermaid
erDiagram
    users ||--o{ workspace_members : "belongs via"
    workspaces ||--o{ workspace_members : "has"
    workspaces ||--o{ monitors : "owns"
    workspaces ||--o{ alert_channels : "configures"
    workspaces ||--o{ billing_heartbeats : "tracks"
    monitors ||--o{ audit_runs : "produces"
    audit_runs ||--o{ alert_deliveries : "emits"
    alert_channels ||--o{ alert_deliveries : "delivers via"

    workspaces {
        UUID id PK
        TEXT slug UK
        TEXT plan_tier
        UUID owner_user_id FK
    }

    monitors {
        UUID id PK
        UUID workspace_id FK
        TEXT url
        TEXT_ARRAY regions
        JSONB multi_step_recipe_json
        INTEGER consecutive_failures
        INTEGER cooldown_minutes
    }

    audit_runs {
        UUID id PK
        UUID workspace_id FK
        UUID monitor_id FK
        TEXT job_status
        TEXT region
        TEXT r2_desktop_key
        TEXT r2_mobile_key
        TEXT trace_key
        TEXT share_slug UK
    }

    alert_channels {
        UUID id PK
        UUID workspace_id FK
        TEXT kind
        BYTEA config_encrypted
    }

    billing_heartbeats {
        UUID id PK
        UUID workspace_id FK
        TEXT provider
        TEXT event_type
        TEXT fulfillment_status
    }
```

### Row-Level Security (RLS) Policies

API requests execute inside a transaction that sets `SET LOCAL app.workspace_id = '<uuid>'`.

```sql
ALTER TABLE monitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_heartbeats ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_monitors ON monitors
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE POLICY tenant_isolation_audit_runs ON audit_runs
  USING (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    OR (is_public = true AND workspace_id IS NULL)
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
    OR workspace_id IS NULL
  );

CREATE POLICY tenant_isolation_alert_channels ON alert_channels
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE POLICY tenant_isolation_alert_deliveries ON alert_deliveries
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE POLICY tenant_isolation_billing_heartbeats ON billing_heartbeats
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);
```

- **Public `/report/:slug` and `/api/badge/:monitorId.svg` Lookup:** Served via narrow `SECURITY DEFINER` database functions that look up strictly by `share_slug` (when `is_public = true`) or `monitor.id` (returning only `name`, `status`, `last_score`, never `webhook_url` or secrets).
- **Worker Role:** Background workers connect with a dedicated `cg_worker` role that claims jobs via `SELECT ... FROM audit_runs WHERE job_status = 'queued' ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`.

---

## 3. Full v0.1 HTTP API Reference (Shipped)

Base URL in local dev: `http://127.0.0.1:4511` (proxied from Vite `http://127.0.0.1:4510` for `/api` and `/demo`).

### 3.1 `GET /api/health`
Health probe.
- **200 OK:**
```json
{
  "ok": true,
  "service": "checkoutguard",
  "timestamp": "2026-12-02T05:45:00.000Z"
}
```

### 3.2 `POST /api/audits`
Runs a synchronous headless Chromium Money-Path Audit and persists an `audit_runs` row.
- **Request Body (`application/json`):**
```json
{
  "url": "https://example.com/pricing",
  "ctaText": "Start Pro Checkout",
  "expectedPrice": "$19/mo",
  "expectedCheckoutHost": "checkout.stripe.com"
}
```
  Only `url` is required; `ctaText`, `expectedPrice`, and `expectedCheckoutHost` are optional.
- **201 Created (`AuditRun`):**
```json
{
  "id": "b62d26d6-0f4f-44c0-9d21-6c8202c3d950",
  "monitorId": null,
  "targetUrl": "http://127.0.0.1:4511/demo/healthy-saas",
  "triggerSource": "manual",
  "status": "pass",
  "score": 100,
  "durationMs": 2180,
  "checks": [
    {
      "id": "availability",
      "label": "Page Availability",
      "status": "pass",
      "weight": 20,
      "score": 20,
      "summary": "Target responded with HTTP 200",
      "details": "http://127.0.0.1:4511/demo/healthy-saas"
    }
  ],
  "consoleErrors": [],
  "networkFailures": [],
  "desktopScreenshot": "desktop-b62d26d6-0f4f-44c0-9d21-6c8202c3d950.png",
  "mobileScreenshot": "mobile-b62d26d6-0f4f-44c0-9d21-6c8202c3d950.png",
  "shareSlug": "k9P2mVxR",
  "createdAt": "2026-12-02T05:45:02.180Z"
}
```
- **400 Bad Request:** `{ "error": "Invalid JSON request body" }` or `UrlValidationError` message (e.g., `"Only http:// and https:// URLs are supported."` or `"Blocked private or loopback host ..."` when `ALLOW_LOCALHOST_TARGETS=false`).
- **500 Internal Server Error:** `{ "error": "Audit failed" }` (or Playwright error message).

### 3.3 `GET /api/reports/:slug`
Fetches a stored `AuditRun` by `share_slug`.
- **200 OK:** Full `AuditRun` JSON object.
- **404 Not Found:** `{ "error": "Report not found" }`.

### 3.4 `GET /api/artifacts/:filename`
Serves captured PNG screenshots from `data/artifacts/`.
- Filename must match `ARTIFACT_BASENAME_RE` (`/^[a-zA-Z0-9._-]+\.png$/`) and resolve cleanly inside `artifactsDir`.
- **200 OK:** Binary PNG with headers `Content-Type: image/png`, `Cache-Control: public, max-age=3600`.
- **400 Bad Request:** `{ "error": "Invalid artifact filename" }` or `{ "error": "Invalid artifact path" }`.
- **404 Not Found:** `{ "error": "Artifact not found" }`.

### 3.5 `GET /api/monitors`
Lists all monitors ordered newest first (`ORDER BY created_at DESC, rowid DESC`).
- **200 OK:**
```json
{
  "monitors": [
    {
      "id": "1d4c3b20-1122-4f9b-b5d4-37c75d45582d",
      "name": "Acme Pro Pricing",
      "url": "https://acme.dev/pricing",
      "ctaText": "Start Pro Checkout",
      "expectedPrice": "$19/mo",
      "expectedCheckoutHost": "checkout.stripe.com",
      "intervalMinutes": 15,
      "webhookUrl": "https://hooks.slack.com/services/T000/B000/XXXX",
      "status": "pending",
      "lastScore": null,
      "lastRunAt": null,
      "createdAt": "2026-12-02T05:46:00.000Z"
    }
  ]
}
```

### 3.6 `POST /api/monitors`
Creates a monitor. Validates `url` and optional `webhookUrl` via `validateTargetUrl`, and requires `intervalMinutes` between `1` and `10080` (defaults to `15`).
- **Request Body:**
```json
{
  "name": "Acme Pro Pricing",
  "url": "https://acme.dev/pricing",
  "ctaText": "Start Pro Checkout",
  "expectedPrice": "$19/mo",
  "expectedCheckoutHost": "checkout.stripe.com",
  "intervalMinutes": 15,
  "webhookUrl": "https://hooks.slack.com/services/T000/B000/XXXX"
}
```
- **201 Created:** `Monitor` JSON object.
- **400 Bad Request:** `{ "error": "Monitor name is required" }`, `{ "error": "intervalMinutes must be between 1 and 10080" }`, or URL validation error.

### 3.7 `DELETE /api/monitors/:id`
Deletes a monitor and cascades deletion to its `audit_runs` and `alert_deliveries`.
- **200 OK:** `{ "deleted": true, "id": "..." }`.
- **404 Not Found:** `{ "error": "Monitor not found" }`.

### 3.8 `POST /api/monitors/:id/run`
Executes an immediate monitor run (`triggerSource: "monitor"`), updates `monitors` (`status`, `last_score`, `last_run_at`), and if `run.status === "fail"` and `monitor.webhookUrl` is set, invokes `sendFailureAlert` and records `alert_deliveries`.
- **200 OK (`RunMonitorResponse`):**
```json
{
  "monitor": { "id": "...", "status": "fail", "lastScore": 35, "...": "..." },
  "run": { "id": "...", "status": "fail", "score": 35, "...": "..." },
  "alertDelivery": {
    "id": "7f3c...",
    "runId": "...",
    "webhookUrl": "https://hooks.example.test/checkoutguard-alerts",
    "status": "sent",
    "httpStatus": 200,
    "payload": {
      "text": "[CheckoutGuard] FAIL (35/100) — http://127.0.0.1:4511/demo/broken-saas",
      "event": "checkoutguard.audit.failed",
      "monitorId": "...",
      "runId": "...",
      "shareSlug": "...",
      "targetUrl": "...",
      "status": "fail",
      "score": 35,
      "durationMs": 2040,
      "failingChecks": [
        { "id": "cta_mobile", "label": "Mobile CTA & Occlusion (390x844)", "summary": "Blocked on 390x844 mobile by aside#mobile-promo-overlay" }
      ],
      "consoleErrorCount": 1,
      "networkFailureCount": 1,
      "createdAt": "2026-12-02T05:47:00.000Z"
    },
    "createdAt": "2026-12-02T05:47:00.200Z"
  }
}
```
  (`alertDelivery` is `null` if `run.status !== "fail"` or `monitor.webhookUrl` is `null`.)
- **404 Not Found:** `{ "error": "Monitor not found" }`.
- **500 Internal Server Error:** `{ "error": "Monitor run failed" }`.

### 3.9 `GET /api/monitors/:id/runs`
Returns the monitor plus up to `25` recent `audit_runs` and `25` recent `alert_deliveries`.
- **200 OK (`MonitorRunsResponse`):** `{ "monitor": { ... }, "runs": [ ... ], "alertDeliveries": [ ... ] }`.
- **404 Not Found:** `{ "error": "Monitor not found" }`.

### 3.10 `GET /api/badge/:monitorId.svg`
Matched via `app.get("/api/badge/:slug", ...)` verifying `slug.endsWith(".svg")`. Renders an XML-escaped SVG badge (`renderStatusBadgeSvg` in [src/server/badge.ts](../src/server/badge.ts)).
- **200 OK:** `Content-Type: image/svg+xml; charset=utf-8`, `Cache-Control: no-cache, max-age=0`.
- **404 Not Found:** `{ "error": "Not found" }` (if missing `.svg` suffix) or `{ "error": "Monitor not found" }`.

### 3.11 Built-In Demo Endpoints (`/demo/*`)
Defined in [src/server/demo-targets.ts](../src/server/demo-targets.ts):
- `GET /demo/healthy-saas` (`200` HTML) — `$19/mo` Pro Plan linking to `/demo/checkout?plan=pro`.
- `GET /demo/checkout` (`200` HTML) — Simulated hosted checkout handoff.
- `GET /demo/broken-saas` (`200` HTML) — Fires `console.error`, fetches `/demo/api/pricing-config`, renders `#mobile-promo-overlay` (`inset: 0` at `@media (max-width: 480px)`), and links CTA to `/demo/broken-checkout`.
- `GET /demo/api/pricing-config` (`500` JSON) — `{ "error": "Upstream pricing config service failed", "code": "PRICING_CONFIG_UNAVAILABLE" }`.
- `GET /demo/broken-checkout` (`500` HTML) — Simulated Stripe publishable key error page.

---

## 4. Planned v1.0+ API Extensions

| Method & Path | Status | Purpose & Contract |
| --- | --- | --- |
| `POST /api/audits` (v1.0 async) | `202 Accepted` | Validates URL + Turnstile token, enqueues job, returns `{ "id": "<uuid>", "jobStatus": "queued", "shareSlug": "...", "streamUrl": "/api/audits/<uuid>/stream" }`. |
| `GET /api/audits/:id/stream` | `200 text/event-stream` | SSE stream emitting `status` events (`queued`, `desktop_started`, `desktop_captured`, `mobile_started`, `mobile_captured`, `handshake_complete`, `completed`, `failed`) with final `AuditRun` JSON on completion. |
| `PATCH /api/monitors/:id` | `200 OK` | Partial update of `name`, `url`, `ctaText`, `expectedPrice`, `expectedCheckoutHost`, `intervalMinutes`, `regions`, `multiStepRecipe`, `cooldownMinutes`, `paused`. |
| `POST /api/alert-channels` | `201 Created` | Registers workspace alert channels (`kind`: `slack \| discord \| telegram \| email \| webhook`) with encrypted secrets; paired with `GET /api/alert-channels`, `DELETE /api/alert-channels/:id`, and `POST /api/alert-channels/:id/test`. |
| `POST /api/billing-heartbeats/:provider` | `202 Accepted` | Receives signed webhook telemetry (`stripe`, `razorpay`, etc.), verifies provider signature or workspace heartbeat token, and persists `billing_heartbeats` health events. |

---

## Related Documents

- [01 — Product Spec & User Flows](./01-product-spec.md)
- [02 — System Architecture, ADRs & Failure Modes](./02-architecture.md)
- [04 — Threat Model, Security & Ops Runbook](./04-security-and-ops.md)
- [05 — Phased Implementation Roadmap](./05-roadmap.md)
