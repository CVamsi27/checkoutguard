# 02 — System Architecture (v0.1 Current vs v1.0 Production), ADRs & Failure Modes

> **Scope Note:** Section 1 describes the exact **Shipped in v0.1 Starter** architecture verified in `src/`. Section 2 defines the **Planned for v1.0** decoupled production architecture.

---

## 1. v0.1 Current Architecture (Shipped Starter)

### Topology Diagram

```mermaid
flowchart LR
    Browser["User Browser (React 19 SPA)"]
    Vite["Vite Dev Server (127.0.0.1:4510)"]
    Hono["Hono HTTP Server (127.0.0.1:4511)"]
    Static["Static Middleware (dist/client)"]
    Demo["Demo Targets (/demo/*)"]
    Auditor["Playwright Runner (chromium.launch per audit)"]
    Scheduler["In-Process Scheduler (ENABLE_SCHEDULER=true, 60s)"]
    SQLite["node:sqlite (data/checkoutguard.db, WAL)"]
    Disk["Local PNG Artifacts (data/artifacts/*.png)"]
    Webhook["Target Webhook URL (sendFailureAlert)"]

    Browser -->|"Dev proxy /api and /demo"| Vite
    Vite --> Hono
    Browser -->|"Production direct"| Hono
    Hono --> Static
    Hono --> Demo
    Hono -->|"POST /api/audits and /api/monitors/:id/run"| Auditor
    Scheduler -->|"executeMonitorRun"| Auditor
    Auditor -->|"Desktop 1280x800 + Mobile 390x844"| Disk
    Hono --> SQLite
    Scheduler --> SQLite
    Hono -->|"On fail status"| Webhook
    Scheduler -->|"On fail status"| Webhook
```

### Runtime Walkthrough (Verified Against Codebase)

1. **Process & Dev Runner:**
   - Development runs via `npm run dev` ([scripts/dev.mjs](../scripts/dev.mjs)), spawning `node --watch src/server/index.ts` and `npx vite`.
   - Vite ([vite.config.ts](../vite.config.ts)) binds `127.0.0.1:4510` (`strictPort: true`) and proxies `/api` and `/demo` to `http://127.0.0.1:4511`.
   - Production runs via `npm run build && npm start`, where [src/server/index.ts](../src/server/index.ts) binds `HOST` (default `127.0.0.1`) and `PORT` (default `4511`), serving the built SPA from `dist/client` via `createStaticMiddleware` ([src/server/static.ts](../src/server/static.ts)).
2. **Synchronous Audit Execution (`src/server/auditor.ts`):**
   - `POST /api/audits` and `POST /api/monitors/:id/run` invoke `runMoneyPathAudit` synchronously within the HTTP request lifecycle.
   - Each call validates the URL (`validateTargetUrl`), launches a fresh headless Chromium process (`await chromium.launch({ headless: true })`), runs a desktop `1280×800` context (including screenshot + CTA inspection + `probeCheckoutClick`), closes it, then runs a mobile `390×844` (`hasTouch: true`) context (screenshot + CTA inspection), and closes the browser in a `finally` block.
   - Screenshots are written synchronously to `data/artifacts/desktop-<runId>.png` and `data/artifacts/mobile-<runId>.png`.
3. **Persistence (`src/server/db.ts`):**
   - Uses Node.js `>=24` built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL;` and `PRAGMA foreign_keys = ON;`.
   - Stores `monitors`, `audit_runs`, and `alert_deliveries` in `data/checkoutguard.db`.
4. **Opt-In Background Scheduler (`src/server/index.ts`):**
   - Disabled by default (`ENABLE_SCHEDULER !== "true"`).
   - When `ENABLE_SCHEDULER=true`, a `setInterval` ticks every `60_000ms`, queries `listMonitors(db)`, skips IDs present in `inFlightMonitors` (`Set<string>`), and runs `executeMonitorRun` whenever `now - Date.parse(lastRunAt ?? createdAt) >= intervalMinutes * 60_000`.
5. **v0.1 Bottlenecks:**
   - Cold `chromium.launch` adds ~400–900ms startup overhead and ~150–300MB RAM spike per concurrent request.
   - Because `POST /api/audits` blocks until Playwright finishes (~2–8 seconds), traffic spikes can exhaust RAM or hit reverse-proxy request timeouts.
   - Local `node:sqlite` and `data/artifacts/` require a single stateful instance and cannot scale horizontally across multiple API or worker replicas.

---

## 2. v1.0 Target Production Architecture (Planned)

### Decoupled API + Worker + Storage Topology

```mermaid
flowchart TD
    Client["Client Browser (SPA + SSE)"]
    Edge["Cloudflare Edge (WAF, Turnstile, Rate Limit)"]
    API["Stateless Hono API Tier (2+ Replicas)"]
    PG[("Managed Postgres (RLS + SKIP LOCKED Queue)")]
    PubSub["Redis / Postgres LISTEN-NOTIFY"]
    Pool["Worker Tier (Pooled Playwright Chromium, Non-Root)"]
    Firewall["Worker Egress Firewall (Blocks RFC1918, Loopback, IMDS)"]
    R2["Cloudflare R2 / S3 (PNGs + .zip Traces)"]
    AlertWorker["Alert Dispatcher (2-Strike Flap + Recovery)"]
    Channels["Slack / Discord / Telegram / Email / HMAC Webhook"]

    Client --> Edge
    Edge --> API
    API -->|"POST /api/audits -> 202 queued"| PG
    API <-->|"GET /api/audits/:id/stream (SSE)"| PubSub
    Pool -->|"Poll FOR UPDATE SKIP LOCKED"| PG
    Pool -->|"Egress traffic"| Firewall
    Firewall -->|"Public HTTPS only"| Internet["Customer Pricing & Checkout Pages"]
    Pool -->|"Upload screenshots + traces"| R2
    Pool -->|"Publish progress & completion"| PubSub
    Pool -->|"Update run status & trigger eval"| PG
    PG --> AlertWorker
    AlertWorker --> Channels
```

### Target Component Responsibilities

1. **API Tier (Stateless Hono):**
   - Handles auth, Cloudflare Turnstile validation on anonymous `POST /api/audits`, rate limiting, URL/SSRF pre-checks, monitor CRUD, badge SVG rendering, and SSE streaming.
   - `POST /api/audits` inserts an `audit_runs` row with `job_status = 'queued'`, returns HTTP `202 Accepted` immediately with `{ id, shareSlug, jobStatus, streamUrl }`, and never runs Chromium in the web container.
2. **Job Queue & Scheduler (`Postgres SKIP LOCKED` or `Redis/BullMQ`):**
   - Phase 1 starts with Postgres `FOR UPDATE SKIP LOCKED` on an `audit_jobs` queue (or `audit_runs` job columns) to avoid running a separate queue broker until concurrency exceeds ~100 jobs/sec; a dedicated scheduler leader (via Postgres advisory lock) enqueues due monitors.
   - Workers emit step progress events (`queued`, `desktop_started`, `desktop_captured`, `mobile_started`, `mobile_captured`, `handshake_complete`, `completed`, `failed`) over Postgres `LISTEN/NOTIFY` or Redis Pub/Sub to power `GET /api/audits/:id/stream` (SSE).
3. **Playwright Worker Pool (`src/server/browser-pool.ts`):**
   - Each worker process keeps a bounded pool (e.g., 1–2 warm Chromium browser instances with `maxConcurrentContexts = 4` per 2 vCPU / 4 GB node).
   - Every audit receives a fresh, isolated `browser.newContext(...)` (zero shared cookies, storage, cache, or listeners), executes with a hard `20s` job deadline, records a Playwright `.zip` trace on failure (or Team tier), and recycles the underlying Chromium process every `100` contexts or when RSS exceeds `1.5 GB`.
4. **Object Storage (`Cloudflare R2` / S3):**
   - Workers upload desktop/mobile PNGs (and Playwright `.zip` traces for failures/Team tier) directly to R2 (`r2_desktop_key`, `r2_mobile_key`, `trace_key`).
   - R2 lifecycle rules automatically purge artifacts after `7d` (Free), `30d` (Indie), or `90d` (Team).
   - API serves artifacts via signed R2 URLs or cached `/api/artifacts/:filename` proxy with strict `Content-Security-Policy` / `X-Content-Type-Options: nosniff`.
5. **2-Strike Flap Protection & Recovery Engine:**
   - Monitors track `consecutive_failures`, `cooldown_minutes`, and active incident state.
   - Strike 1 (`fail` after `pass`/`pending`) increments `consecutive_failures = 1` and schedules an immediate verification re-run in `30s` (without paging the user).
   - Strike 2 (`fail` again) confirms the outage, opens an incident, and fans out notifications via `alert_channels` (Slack, Discord, Telegram, Email, or HMAC-signed JSON webhook).
   - Subsequent failures inside `cooldown_minutes` (default `60m`) are suppressed; once a subsequent run passes, `consecutive_failures` resets to `0` and a recovery (`resolved`) notification fires.

---

## 3. Architectural Decision Records (ADRs)

### ADR-001: Browser Context Pooling vs Cold Chromium Launches
- **Status:** v0.1 uses Cold Launch (`chromium.launch` per run); v1.0 migrates to Context Pooling with Periodic Process Recycling.
- **Context:** In `src/server/auditor.ts`, launching Chromium from scratch guarantees clean OS process teardown on every run (`finally { await browser.close() }`), which makes v0.1 tests deterministic and leak-free. However, cold launches consume ~500–900ms CPU startup per audit and make burst concurrency spike memory unpredictably.
- **Decision:** Keep cold launch in v0.1 for simplicity. In v1.0, introduce a `BrowserPool` managing long-lived Chromium processes (`--disable-dev-shm-usage`), creating **one fresh `BrowserContext` per viewport** (never sharing contexts across tenants or runs), enforcing a `MAX_CONTEXTS_PER_BROWSER = 100` and `MAX_RSS_MB = 1536` recycle policy.
- **Consequences:** Cuts median audit duration by ~600ms and stabilizes worker RSS while retaining strict cookie/cache isolation between targets. Requires health-checking/restarting crashed browser processes cleanly.

### ADR-002: Probing Checkout Handoff Without Submitting Card Details
- **Status:** Accepted across all versions (v0.1 through v2.0).
- **Context:** Teams often ask why CheckoutGuard stops at verifying the checkout destination/modal instead of typing `4242...` test card numbers into Stripe.
- **Decision:** CheckoutGuard clicks the CTA and validates HTTP status, console/network health, and destination billing host/embedded iframe readiness, **without** filling payment forms or submitting transactions.
- **Rationale:**
  1. Production pricing pages use live Stripe/Razorpay keys where `4242` test cards fail intentionally and repeated failed attempts can trigger fraud locks or pollute customer conversion dashboards.
  2. Real-world checkout breakages overwhelmingly occur *before* card entry (broken JS bundle, missing publishable key, mobile overlay occlusion, broken Price ID returning HTTP 500, or unmounted checkout iframe).
  3. Eliminates PCI-DSS cardholder data handling scope entirely.

### ADR-003: Worker Isolation & Network-Level Egress Firewalling
- **Status:** Partially mitigated in v0.1 (`validateTargetUrl`); full isolation required before public multi-tenant launch in v1.0.
- **Context:** Running a full Chromium browser against arbitrary user-supplied URLs executes untrusted JavaScript and makes unrestricted network requests (redirects, DNS lookups, XHR, WebRTC, `<img>` beacons). `validateTargetUrl` in `src/server/auditor.ts` inspects the initial URL string before navigation, which cannot stop DNS rebinding, HTTP `302` redirects to `169.254.169.254`, or subresource fetches to internal services.
- **Decision:** Public multi-tenant deployment MUST run Playwright workers in an isolated, non-root container pool on a dedicated egress-firewalled subnet/namespace that blocks all traffic to RFC1918, loopback, link-local/cloud metadata (`169.254.169.254`), and internal cluster IPs at the OS/network layer, combined with DNS pinning and Playwright `page.route` validation (see [04-security-and-ops.md](./04-security-and-ops.md)).
- **Consequences:** Prevents SSRF even if a Chromium zero-day or DNS-rebinding attack bypasses application-level URL checks.

### ADR-004: `node:sqlite` (v0.1) -> Managed Postgres + RLS (v1.0) Migration Boundary
- **Status:** Accepted.
- **Context:** Node.js `>=24` includes `node:sqlite` (`DatabaseSync`), allowing v0.1 to boot with zero external services and run the entire 17-test suite (`npm test`) in ~7 seconds against temp files. However, SQLite uses single-writer locking and local disk storage, preventing multi-node API + worker separation.
- **Decision:** Keep all SQL behind clean repository functions in `src/server/db.ts` using explicit TypeScript contracts from `src/shared/types.ts`. In v1.0, introduce a Postgres driver (`postgres` / `pg`) implementing the same typed repository boundary plus `audit_jobs` queue and Row-Level Security (`workspace_id`), while optionally preserving SQLite for single-node local dev/self-hosted mode.
- **Consequences:** Zero-friction contributor onboarding today, straightforward horizontal migration when deploying API + Worker containers.

---

## 4. Failure Modes & Degradation Matrix

| Failure Mode | Trigger / Root Cause | v0.1 Current Behavior | v1.0 Target Mitigation & Degradation |
| --- | --- | --- | --- |
| **Target Slow TTFB / Hanging Asset** | Origin server stalls >15s or analytics script hangs `networkidle` | `desktopPage.goto` times out at `15000ms` -> `availability = fail`; `networkidle` wait already degrades gracefully at `2500ms` (`.catch(() => {})`) | Hard `20s` per-job `AbortController`, abort third-party ad/font noise if needed while preserving payment scripts, classify timeout cleanly as `availability: fail` with partial screenshot if DOM rendered. |
| **Bot Challenge / CAPTCHA** | Target site behind Cloudflare Turnstile, DataDome, or AWS WAF JS challenge | Chromium loads challenge page (often `403` or `200` interstitial); CTA not found -> `cta_desktop` / `availability` fails | Detect known challenge markers (`cf-turnstile`, `Just a moment...`, `g-recaptcha`), surface explicit diagnostic `"Blocked by anti-bot challenge"` (`warn` or dedicated error code) instead of misleading `"CTA missing"`, never bypass CAPTCHAs, recommend user allowlist Worker static egress IPs / User-Agent. |
| **Popup Blocking / SPA Modal** | CTA triggers `window.open` blocked or opens embedded modal without URL change | `probeCheckoutClick` catches `context.on("page")` popups; SPA modal without URL change returns `warn` (`"CTA clicked without full navigation or popup"`) | Allow popups cleanly per context, capture popup failures, and add v1.0 DOM/iframe/XHR probe for Stripe Embedded, LemonSqueezy overlay, and Razorpay modals. |
| **Browser OOM / Process Crash** | Heavy target page (video/WebGL/memory leak) exhausts container RAM | Fresh `chromium.launch` crashes -> request returns `500` (`Audit failed`) | Cgroup memory cap per worker (`--memory=2g`), `--disable-dev-shm-usage`, process RSS watchdog recycles crashed browser and marks job `failed` without taking down neighboring API pods; automatic 1x retry on worker crash. |
| **Downstream Webhook / Alert Outage** | Slack/Discord/user webhook times out or returns `5xx` | `sendFailureAlert` times out after `10000ms` and logs `status = "failed"` in `alert_deliveries` without retry | Exponential backoff retries (3 attempts: `10s`, `60s`, `300s`) in dedicated alert dispatcher + fallback email alert to workspace owner if primary webhook fails permanently. |
| **Transient Blip / False Positive Flap** | Single packet drop or momentary CDN hiccup | Immediate `fail` status and immediate single webhook alert on `executeMonitorRun` | 2-strike flap confirmation: 1st fail schedules immediate 30s re-probe; only 2 consecutive fails transition monitor to alertable incident. |

---

## Related Documents

- [01 — Product Spec & User Flows](./01-product-spec.md)
- [03 — Data Model & Full API Contract](./03-data-and-api.md)
- [04 — Threat Model, Security & Ops Runbook](./04-security-and-ops.md)
- [05 — Phased Implementation Roadmap](./05-roadmap.md)
