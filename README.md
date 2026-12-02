# CheckoutGuard

**Synthetic revenue-path & checkout flow monitor** built with **Playwright**, **Hono**, **Node.js `node:sqlite`**, and **React 19**.

CheckoutGuard watches the pages that actually make you money—pricing pages, upgrade CTAs, embedded checkout modals, and live billing handoffs—before customers tell you checkout is broken.

## What It Checks

Every Money-Path Audit runs headless Chromium across **Desktop (`1280×800`)** and **Mobile (`390×844`)** via a pooled, SSRF-hardened worker queue and scores 6 deterministic checks (`0–100`):

1. **Page Availability (`20 pts`)** — Verifies HTTP `< 400` response and successful page load within a hard per-job timeout (`20s` default), while flagging Cloudflare Turnstile or reCAPTCHA anti-bot gates cleanly.
2. **Console & Network Health (`20 pts`)** — Captures uncaught `pageerror`s, `console.error` calls, failed requests, blocked SSRF attempts, and HTTP `>= 400` responses across desktop and mobile.
3. **Desktop CTA Visibility (`15 pts`)** — Locates the primary pricing/checkout CTA (`ctaText` or `/checkout|subscribe|buy|get started|upgrade|start/i`) and checks bounding box & `document.elementFromPoint` unoccluded hit-testing.
4. **Mobile CTA & Occlusion (`15 pts`)** — Verifies the CTA on `390×844` mobile so full-screen cookie banners, chat widgets, or promo modals covering the button fail immediately.
5. **Pricing Visibility (`10 pts`)** — Verifies `expectedPrice` (or detects visible currency pricing) across viewports.
6. **Checkout Handshake Probe (`20 pts`)** — Clicks the desktop CTA without entering payment details, follows same-tab navigation, popup handoffs, or **embedded checkout overlays** (Stripe Embedded, LemonSqueezy overlay, Razorpay modal), checks HTTP `< 400`, and validates the destination against `expectedCheckoutHost` or known billing hosts (`checkout.stripe.com`, `buy.stripe.com`, `lemonsqueezy.com`, `checkout.paddle.com`, `api.razorpay.com`, `checkout.dodopayments.com`, `/demo/checkout`).

## Capabilities (`v1.0-ga` — Phase 1 & Phase 2)

- **Workspace Auth & Cross-Tenant Isolation:** Passwordless magic-link authentication (`POST /api/auth/request-link`, `POST /api/auth/verify`, `GET /api/auth/me`, `POST /api/auth/logout`) backed by SHA-256 hashed single-use links (`15m` TTL), signed `HttpOnly; SameSite=Lax; Path=/` session cookies (`checkoutguard_session`, `7d` TTL), CSRF `Origin` host checks on mutating endpoints, optional `CHECKOUTGUARD_AUTH_MODE="none"` local single-tenant mode, and PostgreSQL `FORCE ROW LEVEL SECURITY` policies in [`db/migrations/0002_auth_alerts_flap.sql`](./db/migrations/0002_auth_alerts_flap.sql). Instant Audits (`/`), shareable `/report/:slug` pages, and SVG badges stay public.
- **Multi-Channel Encrypted Alerts & HMAC Signing:** Workspace alert channels (`slack`, `discord`, `telegram`, `email`, `webhook`) encrypted at rest with AES-256-GCM envelope encryption (`AAD = ${workspaceId}:${channelId}`), masked public displays (`configMasked`), Slack Block Kit / Discord Embed / Telegram Markdown / Resend Email (with offline local preview when unconfigured) / Stripe-style HMAC-SHA256 webhook signatures (`X-CheckoutGuard-Timestamp`, `X-CheckoutGuard-Signature: t=<ts>,v1=<hex>`), and 3-attempt exponential backoff retries (`[1000, 3000]` ms) over `safeWebhookFetch`.
- **2-Strike Flap Protection, Cooldown & Recovery:** Monitors default to `flapThreshold: 2` and `cooldownMinutes: 30` (editable via `PATCH /api/monitors/:id`), suppressing single transient failures, opening an incident and notifying channels on consecutive strike confirmation, suppressing duplicate notifications inside cooldown, dispatching `"monitor.recovered"` alerts when passing again, and supporting `paused` monitor state.
- **Embedded Checkout & Anti-Bot Probes:** Post-click DOM/iframe detection (`src/server/probes/embedded-checkout.ts`) recognizes Stripe Embedded Checkout (`stripe_embedded`), LemonSqueezy overlay (`lemonsqueezy_overlay`), and Razorpay modal (`razorpay_modal`) as `20/20` `pass`, while `.cf-turnstile` and `.g-recaptcha` markers surface explicit `warn` anti-bot diagnostics.
- **Async `202` Audit Queue & Live SSE Streaming:** `POST /api/audits` enqueues an audit row and returns `202 Accepted` immediately; clients stream real-time step progress (`queued` -> `desktop_started` -> `desktop_captured` -> `mobile_started` -> `mobile_captured` -> `handshake_complete` -> `completed`/`failed`) over `GET /api/audits/:id/stream`.
- **Pooled Playwright Execution & Hard Timeouts:** Bounded `BrowserPool` (`maxConcurrent` semaphore, context isolation, automatic browser recycling every `100` uses) with linked `AbortController` `20s` per-job timeouts and standalone worker support (`npm run worker`).
- **DNS, Redirect & Subresource SSRF Hardening:** Pre-navigation DNS validation (`resolveAndValidateUrl`), Playwright `context.route` + Chromium redirect interception blocking private/loopback/CGNAT/link-local/IMDS requests when `ALLOW_LOCALHOST_TARGETS="false"`, `safeWebhookFetch` (`redirect: "error"`), and sensitive query-token redaction (`[REDACTED]`).
- **Failure Trace Capture & Artifact Storage:** Captures Playwright `.zip` traces (`trace-<runId>.zip`) on failing audits via `ArtifactStorage` (`image/png` + `application/zip`, path-traversal checked, `X-Content-Type-Options: nosniff`).

## Architecture

```
checkoutguard/
├── db/migrations/
│   ├── 0001_v1_core.sql              # Target v1.0 PostgreSQL core DDL
│   └── 0002_auth_alerts_flap.sql     # Auth, alert_channels, flap columns & FORCE RLS policies
├── docs/                             # Product, architecture, API, security, roadmap & GTM suite
├── src/
│   ├── shared/types.ts               # Shared TypeScript contracts (Auth, Monitors, AlertChannels, AuditRun)
│   ├── server/
│   │   ├── auth.ts                   # Magic-link auth, signed HttpOnly cookies, CSRF & workspace middleware
│   │   ├── crypto.ts                 # AES-256-GCM envelope encryption, config masking & HMAC webhook signer
│   │   ├── alerts/dispatcher.ts      # Slack/Discord/Telegram/Email/Webhook formatter & 3-attempt backoff
│   │   ├── probes/embedded-checkout.ts # Stripe Embedded, LemonSqueezy, Razorpay & Turnstile/reCAPTCHA probes
│   │   ├── ssrf.ts                   # DNS validation, Playwright SSRF interceptor, safeWebhookFetch, URL redaction
│   │   ├── browser-pool.ts           # Bounded Chromium semaphore pool & automatic browser recycling
│   │   ├── storage.ts                # ArtifactStorage (.png & .zip) + local path-safe storage adapter
│   │   ├── queue.ts                  # SQLite job queue, SSE bus, 2-strike flap evaluator & rate limiter
│   │   ├── worker.ts                 # Standalone background worker process (`npm run worker`)
│   │   ├── auditor.ts                # Playwright Money-Path runner, embedded/anti-bot probes, trace capture
│   │   ├── db.ts                     # node:sqlite (WAL + foreign keys + idempotent Phase 1/2 migrations)
│   │   ├── demo-targets.ts           # Built-in /demo/* healthy, broken, embedded checkout & antibot targets
│   │   ├── badge.ts                  # XML-escaped embeddable SVG status badges
│   │   ├── static.ts                 # Path-safe dist/client static server + SPA fallback
│   │   ├── app.ts                    # Hono REST + SSE API, auth & workspace-scoped route wiring
│   │   └── index.ts                  # Production API server + embedded worker + pause-aware scheduler
│   └── client/
│       ├── App.tsx                   # Public Instant Audit & Reports + Authenticated Monitors & Alert Channels UI
│       ├── main.tsx
│       └── styles.css
├── scripts/dev.mjs                   # Concurrent Hono API + Vite dev runner
└── test/
    ├── auditor.test.ts               # Unit tests (SSRF literal rules, scoring, SVG badge escaping)
    ├── ssrf.test.ts                  # DNS poisoning, URL redaction, webhook redirect & Playwright SSRF tests
    ├── phase1.test.ts                # BrowserPool, ArtifactStorage, SQLite migration/reaper & rate-limiter tests
    ├── auth-rls.test.ts              # Envelope crypto, masking, HMAC signing, magic-link auth, CSRF & isolation
    ├── flap-and-alerts.test.ts       # Multi-channel formatting, 3x backoff retries, 2-strike flap & recovery E2E
    ├── embedded-checkout.test.ts     # Playwright E2E for Stripe/LemonSqueezy/Razorpay embedded & Turnstile probes
    └── api.test.ts                   # End-to-end 202 + SSE + auth + monitor PATCH/run + badge + delete API tests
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

Use the sandbox buttons on the Instant Audit page, or hit the demo endpoints directly:

- `GET /demo/healthy-saas` — Clean `$19/mo` SaaS pricing page linking to `/demo/checkout?plan=pro` (`200 OK`).
- `GET /demo/broken-saas` — Simulated broken SaaS pricing page with `console.error`, failing `500` pricing-config fetch, mobile occlusion overlay (`#mobile-promo-overlay`), and `/demo/broken-checkout` (`500`).
- `GET /demo/embedded-stripe` — Offline-safe `$19/mo` pricing page mounting `#stripe-embedded-checkout` (`[data-stripe-embedded]`) on CTA click.
- `GET /demo/embedded-lemonsqueezy` — Offline-safe `$19/mo` pricing page mounting `.lemonsqueezy-overlay` (`[data-lemonsqueezy-overlay]`) on CTA click.
- `GET /demo/embedded-razorpay` — Offline-safe `$19/mo` pricing page mounting `.razorpay-container` (`[data-razorpay-modal]`) on CTA click.
- `GET /demo/antibot-saas` — Simulated Cloudflare Turnstile challenge gate containing `.cf-turnstile`.

## API Reference

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | Health check (`{ ok: true }`) |
| `POST` | `/api/audits` | Public | Validate URL, enforce IP rate limit, enqueue Playwright audit (`202 Accepted`) |
| `GET` | `/api/audits/:id` | Public | Fetch an audit run (`queued`, `running`, `completed`, or `failed`) |
| `GET` | `/api/audits/:id/stream` | Public | Live SSE progress stream (`text/event-stream`) until `completed` or `failed` |
| `GET` | `/api/reports/:slug` | Public | Fetch a shareable audit report by slug |
| `GET` | `/api/artifacts/:filename` | Public | Serve captured desktop/mobile `.png` screenshots and failure `.zip` traces |
| `GET` | `/api/badge/:monitorId.svg` | Public | Live SVG status badge (`Cache-Control: no-cache, max-age=0`) |
| `POST` | `/api/auth/request-link` | Public | Request a single-use magic sign-in link (`15m` TTL; returns `devToken` outside production) |
| `POST` | `/api/auth/verify` | Public | Verify magic-link token and set signed `HttpOnly` `checkoutguard_session` cookie |
| `GET` | `/api/auth/me` | Workspace | Return active user, workspace, role, and auth mode |
| `POST` | `/api/auth/logout` | Workspace | Revoke active session and clear `checkoutguard_session` cookie |
| `GET` | `/api/monitors` | Workspace | List workspace monitors |
| `POST` | `/api/monitors` | Workspace | Create a workspace monitor (`flapThreshold`, `cooldownMinutes`, `paused`, etc.) |
| `PATCH` | `/api/monitors/:id` | Workspace | Update monitor fields, flap/cooldown settings, or pause/resume (`404` across workspaces) |
| `DELETE` | `/api/monitors/:id` | Workspace | Delete a workspace monitor and cascade its runs/alerts (`404` across workspaces) |
| `POST` | `/api/monitors/:id/run` | Workspace | Trigger a monitor run through the queue, flap evaluator & multi-channel dispatcher |
| `GET` | `/api/monitors/:id/runs` | Workspace | List run history and alert deliveries for a workspace monitor |
| `GET` | `/api/alert-channels` | Workspace | List workspace alert channels with masked credential summaries (`configMasked`) |
| `POST` | `/api/alert-channels` | Workspace | Create an encrypted alert channel (`slack`, `discord`, `telegram`, `email`, `webhook`) |
| `DELETE` | `/api/alert-channels/:id` | Workspace | Delete a workspace alert channel (`404` across workspaces) |
| `POST` | `/api/alert-channels/:id/test` | Workspace | Send a `"channel.test"` probe to an alert channel |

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
| `CHECKOUTGUARD_AUTH_MODE` | `"required"` | Set `"none"` to auto-bind monitor/alert endpoints to a local default workspace |
| `CHECKOUTGUARD_SESSION_SECRET` | dev fallback (non-prod) | Signing key for `checkoutguard_session` cookies (required when `NODE_ENV=production`) |
| `CHECKOUTGUARD_MASTER_KEY_V1` | dev fallback (non-prod) | 32-byte AES-256-GCM KEK (64 hex chars, base64, or 32-byte string; required in prod) |
| `RESEND_API_KEY` | unset | Resend API key for live email alerts (non-prod uses offline preview if unset) |
| `CHECKOUTGUARD_EMAIL_FROM` | `CheckoutGuard <alerts@checkoutguard.local>` | Sender header for email alert payloads |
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
