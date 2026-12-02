# CheckoutGuard

**Synthetic revenue-path & checkout flow monitor** built with **Playwright**, **Hono**, **Node.js `node:sqlite`**, and **React 19**.

CheckoutGuard watches the pages that actually make you money—pricing pages, upgrade CTAs, and live billing handoffs—before customers tell you checkout is broken.

## What It Checks

Every Money-Path Audit runs headless Chromium across **Desktop (`1280×800`)** and **Mobile (`390×844`)** via a pooled, SSRF-hardened worker queue and scores 6 deterministic checks (`0–100`):

1. **Page Availability (`20 pts`)** — Verifies HTTP `< 400` response and successful page load within a hard per-job timeout (`20s` default).
2. **Console & Network Health (`20 pts`)** — Captures uncaught `pageerror`s, `console.error` calls, failed requests, blocked SSRF attempts, and HTTP `>= 400` responses across desktop and mobile.
3. **Desktop CTA Visibility (`15 pts`)** — Locates the primary pricing/checkout CTA (`ctaText` or `/checkout|subscribe|buy|get started|upgrade|start/i`) and checks bounding box & `document.elementFromPoint` unoccluded hit-testing.
4. **Mobile CTA & Occlusion (`15 pts`)** — Verifies the CTA on `390×844` mobile so full-screen cookie banners, chat widgets, or promo modals covering the button fail immediately.
5. **Pricing Visibility (`10 pts`)** — Verifies `expectedPrice` (or detects visible currency pricing) across viewports.
6. **Checkout Handshake Probe (`20 pts`)** — Clicks the desktop CTA without entering payment details, follows same-tab navigation or popup handoff, checks HTTP `< 400`, and validates the destination against `expectedCheckoutHost` or known billing hosts (`checkout.stripe.com`, `buy.stripe.com`, `lemonsqueezy.com`, `checkout.paddle.com`, `api.razorpay.com`, `checkout.dodopayments.com`, `/demo/checkout`).

## Phase 1 (`v0.2` Hardened Core) Capabilities

- **Async `202` Audit Queue & Live SSE Streaming:** `POST /api/audits` enqueues an audit row and returns `202 Accepted` immediately; clients stream real-time step progress (`queued` -> `desktop_started` -> `desktop_captured` -> `mobile_started` -> `mobile_captured` -> `handshake_complete` -> `completed`/`failed`) over `GET /api/audits/:id/stream` (with polling fallback in the UI) and fetch full results via `GET /api/audits/:id`.
- **Pooled Playwright Execution & Hard Timeouts:** Bounded `BrowserPool` (`maxConcurrent` semaphore, context isolation, automatic browser recycling every `100` uses) with linked `AbortController` `20s` per-job timeouts and standalone worker process support (`npm run worker`).
- **DNS, Redirect & Subresource SSRF Hardening:** Pre-navigation DNS A/AAAA resolution validation (`resolveAndValidateUrl`), Playwright `context.route` + Chromium redirect interception blocking private/loopback/CGNAT/link-local/IMDS (`169.254.169.254`) requests and HTTP `302` redirects when `ALLOW_LOCALHOST_TARGETS="false"`, `safeWebhookFetch` (`redirect: "error"`), and sensitive query-token redaction (`[REDACTED]`).
- **Failure Trace Capture & Artifact Storage:** Captures Playwright `.zip` traces (`trace-<runId>.zip`) on failing audits via `ArtifactStorage` (`image/png` + `application/zip`, path-traversal checked, `X-Content-Type-Options: nosniff`) with a **Download Failure Trace (.zip)** action on failed reports.
- **Per-IP Rate Limiting & Postgres DDL Baseline:** Sliding-window IP rate limiter on `POST /api/audits` (`429 Too Many Requests` + `Retry-After`) and initial v1.0 PostgreSQL migration in [`db/migrations/0001_v1_core.sql`](./db/migrations/0001_v1_core.sql).

## Architecture

```
checkoutguard/
├── db/migrations/
│   └── 0001_v1_core.sql         # Target v1.0 PostgreSQL core DDL
├── docs/                        # Product, architecture, API, security, roadmap & GTM suite
├── src/
│   ├── shared/types.ts          # Shared TypeScript contracts (AuditRun, JobStatus, SSE events)
│   ├── server/
│   │   ├── ssrf.ts              # DNS validation, Playwright SSRF interceptor, safeWebhookFetch, URL redaction
│   │   ├── browser-pool.ts      # Bounded Chromium semaphore pool & automatic browser recycling
│   │   ├── storage.ts           # ArtifactStorage (.png & .zip) + local path-safe storage adapter
│   │   ├── queue.ts             # SQLite job queue, SSE event bus, stale reaper, SlidingWindowRateLimiter
│   │   ├── worker.ts            # Standalone background worker process (`npm run worker`)
│   │   ├── auditor.ts           # Playwright Money-Path runner, failure trace capture, webhook alerts
│   │   ├── db.ts                # node:sqlite (WAL + foreign keys + idempotent migrations)
│   │   ├── demo-targets.ts      # Built-in /demo/healthy-saas & /demo/broken-saas targets
│   │   ├── badge.ts             # XML-escaped embeddable SVG status badges
│   │   ├── static.ts            # Path-safe dist/client static server + SPA fallback
│   │   ├── app.ts               # Hono REST + SSE API & route wiring
│   │   └── index.ts             # Production API server + embedded worker + opt-in scheduler
│   └── client/
│       ├── App.tsx              # Instant Audit (live SSE progress), Monitors, and Shareable Report views
│       ├── main.tsx
│       └── styles.css
├── scripts/dev.mjs              # Concurrent Hono API + Vite dev runner
└── test/
    ├── auditor.test.ts          # Unit tests (SSRF literal rules, scoring, SVG badge escaping)
    ├── ssrf.test.ts             # DNS poisoning, URL redaction, webhook redirect & Playwright SSRF tests
    ├── phase1.test.ts           # BrowserPool, ArtifactStorage, SQLite migration/reaper & rate-limiter tests
    └── api.test.ts              # End-to-end 202 + SSE + trace .zip + 429 + monitors API integration tests
```

## Quickstart

**Requirements:** Node.js `>= 24` (native TypeScript execution + built-in `node:sqlite`).

```bash
npm install
npx playwright install chromium   # if Chromium is not already cached locally
npm run dev
```

- **Frontend (Vite):** `http://127.0.0.1:4510` (proxies `/api` and `/demo` to `127.0.0.1:4511`)
- **Backend (Hono):** `http://127.0.0.1:4511`

### Production Build, Start & Standalone Worker

```bash
npm run build
npm start

# Optional: run a dedicated worker process alongside DISABLE_EMBEDDED_WORKER=true npm start
npm run worker
```

## Built-In Demo Sandbox Targets

Use the **Audit Healthy Demo** and **Audit Broken Demo** buttons on the Instant Audit page, or hit the demo endpoints directly:

- `GET /demo/healthy-saas` — Clean `$19/mo` SaaS pricing page linking to `/demo/checkout?plan=pro` (`200 OK`).
- `GET /demo/broken-saas` — Simulated broken SaaS pricing page exhibiting:
  1. `console.error("Stripe.js failed to initialize: missing publishable key")`
  2. Failing `fetch("/demo/api/pricing-config")` (`500`)
  3. Mobile-only (`@media (max-width: 480px)`) full-screen promo/cookie overlay occluding `"Start Pro Checkout"`
  4. Checkout link leading to `/demo/broken-checkout` (`500 Internal Server Error`)

## API Reference

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Health check (`{ ok: true }`) |
| `POST` | `/api/audits` | Validate URL, enforce IP rate limit, enqueue Playwright audit (`202 Accepted`) |
| `GET` | `/api/audits/:id` | Fetch an audit run (`queued`, `running`, `completed`, or `failed`) |
| `GET` | `/api/audits/:id/stream` | Live SSE progress stream (`text/event-stream`) until `completed` or `failed` |
| `GET` | `/api/reports/:slug` | Fetch a shareable audit report by slug |
| `GET` | `/api/artifacts/:filename` | Serve captured desktop/mobile `.png` screenshots and failure `.zip` traces |
| `GET` | `/api/monitors` | List configured monitors |
| `POST` | `/api/monitors` | Create a monitor (`name`, `url`, optional `ctaText`, `expectedPrice`, `expectedCheckoutHost`, `intervalMinutes`, `webhookUrl`) |
| `DELETE` | `/api/monitors/:id` | Delete a monitor and cascade its runs/alerts |
| `POST` | `/api/monitors/:id/run` | Trigger a monitor run through the queue/pool pipeline (sends webhook alert on `fail`) |
| `GET` | `/api/monitors/:id/runs` | List run history and alert deliveries for a monitor |
| `GET` | `/api/badge/:monitorId.svg` | Live SVG status badge (`Cache-Control: no-cache, max-age=0`) |

## Embeddable Status Badge

```markdown
[![CheckoutGuard](http://127.0.0.1:4511/api/badge/<monitorId>.svg)](http://127.0.0.1:4511/monitors)
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4511` | Hono HTTP server port |
| `HOST` | `127.0.0.1` | Server bind hostname |
| `DATA_DIR` | `./data` | Directory for `checkoutguard.db` and `artifacts/` |
| `ALLOW_LOCALHOST_TARGETS` | `"true"` | Set `"false"` to block loopback, DNS-rebound, and private network audit/webhook URLs |
| `ENABLE_SCHEDULER` | `"false"` | Set `"true"` to enable the background interval monitor loop in `src/server/index.ts` |
| `DISABLE_EMBEDDED_WORKER` | `"false"` | Set `"true"` in API-only mode when running `npm run worker` separately |
| `MAX_CONCURRENT_AUDITS` | `2` | Maximum concurrent Playwright audits per `BrowserPool` |
| `MAX_USES_PER_BROWSER` | `100` | Number of audit runs before recycling the underlying Chromium process |
| `AUDIT_TIMEOUT_MS` | `20000` | Hard per-audit timeout in milliseconds |
| `AUDIT_RATE_LIMIT_PER_IP` | `60` | Maximum `POST /api/audits` requests per IP per 10-minute window |

## Testing & Verification

```bash
npm run typecheck
npm test
npm run build
```

## Documentation & Full Plan

The full engineering, security, and go-to-market plan lives in [`docs/`](./docs/01-product-spec.md):

| Document | Focus |
| --- | --- |
| [01 — Product Specification & User Flows](./docs/01-product-spec.md) | Target personas, competitive wedge vs UptimeRobot/Better Stack/Checkly/Datadog/PageCrawl, scoring rubric, user flows & non-goals |
| [02 — System Architecture & ADRs](./docs/02-architecture.md) | `v0.1` single-process vs `v1.0` decoupled API/Worker/R2/SSE architecture, ADRs & failure-mode matrix |
| [03 — Data Model & Full API Contract](./docs/03-data-and-api.md) | SQLite DDL, target `v1.0+` Postgres DDL with RLS, complete HTTP API reference & SSE/webhook contracts |
| [04 — Security, Hardening & Ops Runbook](./docs/04-security-and-ops.md) | DNS-rebinding/redirect SSRF defenses, Turnstile/DoS controls, deployment topology, SLIs/SLOs & runbooks |
| [05 — Phased Implementation Roadmap](./docs/05-roadmap.md) | Phase 1–4 execution plan (queue/pool/SSRF/R2 -> auth/alerts/embedded probes -> Stripe/heartbeat -> multi-region/recipes) & verification gates |
| [06 — GTM, Pricing & Unit Economics](./docs/06-gtm-and-pricing.md) | Free / `$12` Indie / `$29` Team tiers, itemized COGS math (`>81%` gross margin), viral report/badge loops & 4-week launch plan |

## License

MIT © 2026 Vamsi Krishna Chandaluri
