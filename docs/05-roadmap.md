# 05 — Phased Implementation Plan (Phase 1 to Phase 4), Exact File Changes & Verification Gates

> **Starting Baseline (`v0.1.0`):** Single-process Hono + React 19 + `node:sqlite` + synchronous `chromium.launch` starter passing `npm run typecheck` and `17/17` tests (`5` suites) via `npm test`.

---

## Roadmap Progression Summary

| Phase | Target Release | Core Objective | Key Milestones |
| --- | --- | --- | --- |
| **Phase 1** | `v1.0-alpha` | Scale & Hardening | Async `202` queue (`SKIP LOCKED`), pooled Playwright contexts, DNS/redirect SSRF defense, Cloudflare R2 storage, SSE live progress |
| **Phase 2** | `v1.0-ga` | Production SaaS Launch | Workspace auth + Postgres RLS, Slack/Discord/Telegram/Email alerts, 2-strike flap protection, Stripe/LemonSqueezy/Razorpay embedded probes |
| **Phase 3** | `v1.5` | Revenue & Retention | Payment webhook heartbeat (`POST /api/billing-heartbeats/:provider`), Stripe flat-rate billing (`Free`/`Indie`/`Team`), public report gallery & Verified badges |
| **Phase 4** | `v2.0` | Global & Deep Flows | Multi-region workers (`us-east`, `eu-central`, `ap-south`) + multi-step click recipes (`pricing -> modal -> signup -> checkout`) |

---

## Phase 1: Async Job Queue, Browser Pool, DNS/Redirect SSRF Hardening & R2 Storage

### Exact Files to Create / Modify
- **Create:**
  - `src/server/ssrf.ts` — Pre-resolved DNS pinning (`dns.lookup(..., { all: true })`), CIDR blocklist reuse, Playwright `context.route("**/*", ...)` redirect & subresource validator, and safe webhook `fetch` dispatcher (`redirect: "error"`).
  - `src/server/browser-pool.ts` — Bounded Chromium worker pool with context recycling (`MAX_CONTEXTS_PER_BROWSER = 100`, RSS watchdog `1536 MB`) and hard `20s` per-job `AbortController`.
  - `src/server/storage.ts` — S3-compatible R2 artifact uploader/reader (`putArtifact`, `getArtifactSignedUrl`, query-param redactor) with local filesystem fallback for dev/test.
  - `src/server/queue.ts` — Postgres `FOR UPDATE SKIP LOCKED` job claimer, stale job reaper (`started_at < now() - interval '60 seconds'`), and SSE event emitter (`LISTEN/NOTIFY` or Redis Pub/Sub).
  - `src/server/worker.ts` — Standalone worker entrypoint (`npm run worker`) decoupled from the HTTP API process.
  - `db/migrations/0001_v1_core.sql` — Initial Postgres schema (`monitors`, `audit_runs`, `alert_deliveries`, queue indexes).
- **Modify:**
  - [src/shared/types.ts](../src/shared/types.ts) — Add `JobStatus` (`"queued" | "running" | "completed" | "failed"`), `r2DesktopKey`, `r2MobileKey`, `traceKey`, and `AuditStreamEvent`.
  - [src/server/auditor.ts](../src/server/auditor.ts) — Accept pooled `Browser` + `AbortSignal`, attach `ssrf.ts` route interceptor, emit step callbacks (`desktop_started`, `desktop_captured`, `mobile_started`, `mobile_captured`, `handshake_complete`), capture Playwright `.zip` trace on failure, and enforce redirect checks in `sendFailureAlert`.
  - [src/server/db.ts](../src/server/db.ts) — Introduce repository interface supporting Postgres (`pg` / `postgres`) alongside existing `node:sqlite` local mode.
  - [src/server/app.ts](../src/server/app.ts) — Convert `POST /api/audits` to enqueue + return `202` (with Turnstile + rate-limit middleware), add `GET /api/audits/:id/stream` (SSE), and proxy/redirect `/api/artifacts/:filename` from R2.
  - [src/server/index.ts](../src/server/index.ts) — Leader-locked scheduler enqueueing due monitors instead of calling `runMoneyPathAudit` in-process.
  - [src/client/App.tsx](../src/client/App.tsx) — Connect `InstantAuditPage` to `EventSource` (`/api/audits/:id/stream`) for real-time step progress.

### Schema Migrations (Phase 1)
- Add `job_status`, `r2_desktop_key`, `r2_mobile_key`, `trace_key`, `error_message`, `started_at`, `completed_at` to `audit_runs`.
- Add partial queue index `idx_audit_runs_queue ON audit_runs (job_status, region, created_at ASC) WHERE job_status = 'queued'`.

### Acceptance Criteria
1. `POST /api/audits` returns `202 Accepted` in `< 150ms` and streams progress events until `completed` or `failed`.
2. DNS rebinding (`127.0.0.1` A record), `HTTP 302 -> http://169.254.169.254/latest/meta-data/`, and subresource `fetch("http://10.0.0.1")` inside Playwright are blocked and fail cleanly when `ALLOW_LOCALHOST_TARGETS=false`.
3. Worker crashes or `>20s` stalls never block API replicas and release browser memory cleanly.
4. Desktop/mobile PNGs and failure `.zip` traces persist to R2 (or local mock adapter in CI) with sensitive query tokens redacted.

### Automated Verification Gates
- Unit tests in `test/ssrf.test.ts` validating DNS resolution rejection, `302` redirect interception, and `sendFailureAlert` redirect rejection.
- Integration tests in [test/api.test.ts](../test/api.test.ts) covering `202` -> SSE `completed` flow against `/demo/healthy-saas` and `/demo/broken-saas`.
- `npm run typecheck && npm test && npm run build`.

---

## Phase 2: Workspace Auth, Multi-Channel Alerts, 2-Strike Flap Protection & Embedded Checkout Probes

### Exact Files to Create / Modify
- **Create:**
  - `src/server/auth.ts` — Magic-link / password session auth (`HttpOnly` signed cookie), workspace context middleware, and Postgres `SET LOCAL app.workspace_id` wrapper.
  - `src/server/crypto.ts` — AES-256-GCM envelope encryption for `alert_channels.config_encrypted` and HMAC-SHA256 webhook payload signer (`X-CheckoutGuard-Signature`).
  - `src/server/alerts/dispatcher.ts` — Channel adapters for Slack Block Kit, Discord Embeds, Telegram Bot API, Transactional Email (Resend/SES), and HMAC-signed webhooks with 3-attempt exponential backoff.
  - `src/server/probes/embedded-checkout.ts` — Post-click DOM/iframe/network probe detecting **Stripe Embedded Checkout**, **LemonSqueezy overlay**, and **Razorpay modal** mounts.
  - `db/migrations/0002_auth_alerts_flap.sql` — `users`, `workspaces`, `workspace_members`, `alert_channels`, `consecutive_failures`, `cooldown_minutes`, `last_alerted_at`, `paused`, and RLS policies.
- **Modify:**
  - [src/shared/types.ts](../src/shared/types.ts) — Add `Workspace`, `AlertChannel`, `AlertChannelKind`, and `UpdateMonitorInput`.
  - [src/server/auditor.ts](../src/server/auditor.ts) — Integrate `embedded-checkout.ts` inside `probeCheckoutClick` when click completes without navigation/popup, and add anti-bot challenge detection (`cf-turnstile`, `g-recaptcha`).
  - [src/server/app.ts](../src/server/app.ts) — Add auth routes, `PATCH /api/monitors/:id`, `POST /api/alert-channels`, `GET /api/alert-channels`, `DELETE /api/alert-channels/:id`, `POST /api/alert-channels/:id/test`, and 2-strike + recovery state machine in worker completion handler.
  - [src/client/App.tsx](../src/client/App.tsx) — Add login/workspace switcher, Monitor edit modal (`PATCH`), Alert Channels settings UI, and incident recovery badges.

### Schema Migrations (Phase 2)
- Create `users`, `workspaces`, `workspace_members`, `alert_channels`.
- Add `workspace_id`, `consecutive_failures`, `cooldown_minutes`, `last_alerted_at`, `paused` to `monitors` and `workspace_id`, `is_public` to `audit_runs`.
- Enable Postgres Row-Level Security policies across all tenant tables + narrow `SECURITY DEFINER` lookup for public `/report/:slug` and `/api/badge/:monitorId.svg`.

### Acceptance Criteria
1. Cross-tenant isolation verified: Workspace A cannot read, edit, or delete Workspace B's monitors, runs, or alert channels (`404`/`403` + RLS enforcement).
2. A single simulated fail followed by a pass records `consecutive_failures = 0` and sends **zero** alerts (2-strike flap suppression); two consecutive fails trigger Slack/Discord/Telegram/Email/Webhook alerts, and a subsequent pass sends a `resolved` recovery alert.
3. Simulated embedded checkout targets (Stripe Embedded iframe, LemonSqueezy overlay, Razorpay modal) score `20/20` `pass` on `checkout_handshake` without false `warn`.

### Automated Verification Gates
- `test/rls.test.ts` verifying Postgres RLS tenant isolation.
- `test/flap-and-alerts.test.ts` verifying 2-strike suppression, cooldown window, recovery alert, and HMAC signature verification.
- `test/embedded-checkout.test.ts` running Playwright against mock Stripe Embedded, LemonSqueezy, and Razorpay fixtures.
- `npm run typecheck && npm test && npm run build`.

---

## Phase 3: Stripe/Razorpay Webhook Heartbeat, Flat-Rate Billing Plans & Public Report Gallery / Badges

### Exact Files to Create / Modify
- **Create:**
  - `src/server/billing-heartbeat.ts` — Signed heartbeat ingestion (`POST /api/billing-heartbeats/:provider`), Stripe/Razorpay signature verification, stale-heartbeat detector, and frontend/fulfillment correlation logic.
  - `src/server/stripe-billing.ts` — Flat-rate subscription checkout (`Free` `$0`, `Indie` `$12/mo`, `Team` `$29/mo`), Stripe customer portal, webhook sync (`checkout.session.completed`, `customer.subscription.updated/deleted`), and plan quota guardrails (monitor count, min interval, retention days).
  - `db/migrations/0003_billing_heartbeat.sql` — `billing_heartbeats` table, `workspaces.plan_tier`, `workspaces.stripe_customer_id`, `workspaces.stripe_subscription_id`, `audit_runs.gallery_opted_in`.
- **Modify:**
  - [src/server/app.ts](../src/server/app.ts) — Add `/api/billing-heartbeats/:provider`, `/api/billing/checkout`, `/api/billing/portal`, `/api/billing/webhook`, `/api/gallery` endpoints, and plan quota enforcement on `POST /api/monitors` / `PATCH /api/monitors/:id`.
  - [src/server/badge.ts](../src/server/badge.ts) — Add `"CheckoutGuard Verified"` badge variant (`theme=verified`) while preserving existing default SVG badge contract.
  - [src/client/App.tsx](../src/client/App.tsx) — Add Billing & Plan tier page, Billing Heartbeat status panel on Monitors, and `/gallery` public report showcase.

### Schema Migrations (Phase 3)
- Create `billing_heartbeats` table (`workspace_id`, `provider`, `external_event_id`, `event_type`, `fulfillment_status`, `latency_ms`, `received_at`).
- Add `plan_tier`, `stripe_customer_id`, `stripe_subscription_id` to `workspaces` and `gallery_opted_in` boolean to `audit_runs`.

### Acceptance Criteria
1. Free tier blocks creating a 2nd monitor or setting `intervalMinutes < 60` with HTTP `402` / `403` upgrade prompt; Indie allows 10 monitors @ `15m`; Team allows 50 monitors @ `5m`.
2. Upgrading via Stripe test-mode webhook unlocks Indie/Team quotas immediately; cancellation downgrades cleanly without deleting existing monitors (pauses excess monitors safely).
3. Missing/failing `billing_heartbeats` alongside passing synthetic UI checks raises a correlated fulfillment warning.

### Automated Verification Gates
- `test/billing-quotas.test.ts` testing Free/Indie/Team quota boundaries and Stripe webhook signature handling.
- `test/heartbeat.test.ts` verifying idempotent `billing_heartbeats` ingestion (`UNIQUE (workspace_id, provider, external_event_id)`) and stale-alert triggers.
- `npm run typecheck && npm test && npm run build`.

---

## Phase 4: Multi-Region Workers (US/EU/IN) & Multi-Step Click Recipes

### Exact Files to Create / Modify
- **Create:**
  - `src/server/recipes.ts` — Schema validator and Playwright step executor for deterministic multi-step revenue flows (`goto`, `click`, `fill_test_email`, `wait_for_selector`, `assert_text`, `assert_unoccluded`, `probe_checkout`) with strict allowlist of non-payment actions (enforcing ADR-002).
  - `db/migrations/0004_regions_recipes.sql` — Indexing & constraints for multi-region dispatch (`us-east`, `eu-central`, `ap-south`) and `multi_step_recipe_json`.
- **Modify:**
  - [src/shared/types.ts](../src/shared/types.ts) — Add `RegionCode` (`"us-east" | "eu-central" | "ap-south"`), `RecipeStep`, and per-step check outputs.
  - [src/server/auditor.ts](../src/server/auditor.ts) — Execute `multi_step_recipe_json` steps when configured on a monitor (e.g., `pricing -> plan modal -> signup step -> checkout handoff`), capturing screenshots/diagnostics at the failing step.
  - `src/server/worker.ts` (created in Phase 1) — Regional worker flag (`WORKER_REGION=us-east|eu-central|ap-south`) claiming `WHERE region = $1` queue rows.
  - [src/server/index.ts](../src/server/index.ts) — Round-robin regional scheduler for Team monitors + regional confirmation before alerting.
  - [src/client/App.tsx](../src/client/App.tsx) — Region selector checkboxes (`us-east`, `eu-central`, `ap-south`) and visual multi-step recipe builder UI.

### Schema Migrations (Phase 4)
- Populate `monitors.regions` (`TEXT[]`), `monitors.multi_step_recipe_json` (`JSONB`), and `audit_runs.region` (`TEXT`), plus composite worker index `(job_status, region, created_at ASC)`.

### Acceptance Criteria
1. Regional workers in `us-east`, `eu-central`, and `ap-south` strictly claim jobs matching their `WORKER_REGION`.
2. Multi-step recipe (`pricing -> tier toggle -> modal -> signup email -> checkout`) executes safely end-to-end without touching credit card fields, pinpointing the exact failing step and capturing a Playwright `.zip` trace.
3. Regional consensus prevents a single-region CDN hiccup from paging Team users when the other two regions pass.

### Automated Verification Gates
- `test/recipes.test.ts` validating recipe JSON schema, disallowing payment-card field inputs, and running an E2E Playwright multi-step fixture (`pricing -> modal -> signup -> /demo/checkout`).
- `test/multi-region-queue.test.ts` confirming regional job claiming and 2-of-3 region alert confirmation.
- `npm run typecheck && npm test && npm run build`.

---

## Post-`v1.0` Roadmap & RevPulse Convergence (`v1.0.1` → `v2.0`)

Beyond completing Phases 1–4 above (`test/*.test.ts`, Playwright `1.63.0`, `src/server/auditor.ts`, `src/server/worker.ts`), CheckoutGuard's long-term trajectory pairs standalone CI checkout gating with native convergence into [**RevPulse**](https://github.com/CVamsi27/revpulse).

### `v1.0.1` — Dependency Hygiene & Containerized Worker Packaging
- Review and merge open Dependabot PR `checkoutguard#1` (`@hono/node-server` `1.19.19 -> 2.1.6`) with `npm run typecheck && npm test && npm run build` passing.
- Ship reproducible Docker packaging (`worker` script `node src/server/worker.ts` + pinned Playwright Chromium binaries) and health checks for regional probe runners.

### `v1.1.0` — CI Preview Deploy Gate (`checkoutguard check`) & Trace Viewer
- Add a headless CLI subcommand (`checkoutguard check --url <preview-url>`) designed for GitHub Actions pull-request gates, failing PR merges if pricing tiers fail to render, checkout buttons are obscured, or Stripe/Razorpay handoffs return `>= 400`.
- Bundle inspectable Playwright `.zip` failure traces and before/after DOM diffs directly inside audit run history.

### `v1.2.0` — Native RevPulse Convergence
- Integrate CheckoutGuard probe workers directly as RevPulse's headless multi-step checkout layer (`src/server/auditor.ts` -> RevPulse correlated incident scoring), uniting frontend checkout probes with backend webhook replay and entitlement drift in one control plane.

### `v2.0.0` — Global Synthetic POP Mesh & Visual Pricing Regression
- Autonomous multi-region PoP workers (`us-east`, `eu-central`, `ap-south`) enforcing 2-of-3 quorum before paging on checkout outages.
- Automated screenshot diffing on pricing cards and modal checkout dialogs, plus optional post-checkout RUM funnel drop-off alerts.

---

## Related Documents

- [01 — Product Spec & User Flows](./01-product-spec.md)
- [02 — System Architecture, ADRs & Failure Modes](./02-architecture.md)
- [03 — Data Model & Full API Contract](./03-data-and-api.md)
- [04 — Threat Model, Security & Ops Runbook](./04-security-and-ops.md)
- [06 — GTM, Pricing & Unit Economics](./06-gtm-and-pricing.md)
