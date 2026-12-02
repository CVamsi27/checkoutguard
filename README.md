# CheckoutGuard

**Synthetic revenue-path & checkout flow monitor** built with **Playwright**, **Hono**, **Node.js `node:sqlite`**, and **React 19**.

CheckoutGuard watches the pages that actually make you money—pricing pages, upgrade CTAs, and live billing handoffs—before customers tell you checkout is broken.

## What It Checks

Every Money-Path Audit launches headless Chromium across **Desktop (`1280×800`)** and **Mobile (`390×844`)** and scores 6 deterministic checks (`0–100`):

1. **Page Availability (`20 pts`)** — Verifies HTTP `< 400` response and successful page load.
2. **Console & Network Health (`20 pts`)** — Captures uncaught `pageerror`s, `console.error` calls, failed requests, and HTTP `>= 400` responses across desktop and mobile.
3. **Desktop CTA Visibility (`15 pts`)** — Locates the primary pricing/checkout CTA (`ctaText` or `/checkout|subscribe|buy|get started|upgrade|start/i`) and checks bounding box & `document.elementFromPoint` unoccluded hit-testing.
4. **Mobile CTA & Occlusion (`15 pts`)** — Verifies the CTA on `390×844` mobile so full-screen cookie banners, chat widgets, or promo modals covering the button fail immediately.
5. **Pricing Visibility (`10 pts`)** — Verifies `expectedPrice` (or detects visible currency pricing) across viewports.
6. **Checkout Handshake Probe (`20 pts`)** — Clicks the desktop CTA without entering payment details, follows same-tab navigation or popup handoff, checks HTTP `< 400`, and validates the destination against `expectedCheckoutHost` or known billing hosts (`checkout.stripe.com`, `buy.stripe.com`, `lemonsqueezy.com`, `checkout.paddle.com`, `api.razorpay.com`, `checkout.dodopayments.com`, `/demo/checkout`).

## Architecture

```
checkoutguard/
├── docs/                        # Product, architecture, API, security, roadmap & GTM suite
├── src/
│   ├── shared/types.ts          # Shared TypeScript contracts
│   ├── server/
│   │   ├── auditor.ts           # SSRF URL validator, Playwright runner, webhook alerts
│   │   ├── db.ts                # node:sqlite (WAL + foreign keys) schema & CRUD
│   │   ├── demo-targets.ts      # Built-in /demo/healthy-saas & /demo/broken-saas targets
│   │   ├── badge.ts             # XML-escaped embeddable SVG status badges
│   │   ├── static.ts            # Path-safe dist/client static server + SPA fallback
│   │   ├── app.ts               # Hono REST API & route wiring
│   │   └── index.ts             # Production server + opt-in interval scheduler
│   └── client/
│       ├── App.tsx              # Instant Audit, Monitors, and Shareable Report views
│       ├── main.tsx
│       └── styles.css
├── scripts/dev.mjs              # Concurrent Hono API + Vite dev runner
└── test/
    ├── auditor.test.ts          # Unit tests (SSRF rules, scoring, SVG badge escaping)
    └── api.test.ts              # End-to-end Playwright + HTTP API + SQLite integration tests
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

### Production Build & Start

```bash
npm run build
npm start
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
| `POST` | `/api/audits` | Run an instant Playwright Money-Path Audit and persist report |
| `GET` | `/api/reports/:slug` | Fetch a shareable audit report by slug |
| `GET` | `/api/artifacts/:filename` | Serve captured desktop/mobile PNG screenshots |
| `GET` | `/api/monitors` | List configured monitors |
| `POST` | `/api/monitors` | Create a monitor (`name`, `url`, optional `ctaText`, `expectedPrice`, `expectedCheckoutHost`, `intervalMinutes`, `webhookUrl`) |
| `DELETE` | `/api/monitors/:id` | Delete a monitor and cascade its runs/alerts |
| `POST` | `/api/monitors/:id/run` | Trigger a monitor run (sends webhook alert on `fail`) |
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
| `ALLOW_LOCALHOST_TARGETS` | `"true"` | Set `"false"` to block loopback & private network audit/webhook URLs |
| `ENABLE_SCHEDULER` | `"false"` | Set `"true"` to enable the background interval monitor loop in `src/server/index.ts` |

## Testing & Verification

```bash
npm run typecheck
npm test
npm run build
```

## Documentation & Full Plan

CheckoutGuard `v0.1.0` ships today as a functional single-node starter (Hono + React 19 + `node:sqlite` + synchronous headless Chromium + local PNG artifacts + opt-in scheduler). The full engineering, security, and go-to-market plan from `v0.1` starter to `v1.0` / `v1.5` / `v2.0` production SaaS lives in [`docs/`](./docs/01-product-spec.md):

| Document | Focus |
| --- | --- |
| [01 — Product Specification & User Flows](./docs/01-product-spec.md) | Target personas, competitive wedge vs UptimeRobot/Better Stack/Checkly/Datadog/PageCrawl, scoring rubric, user flows & non-goals |
| [02 — System Architecture & ADRs](./docs/02-architecture.md) | `v0.1` single-process vs `v1.0` decoupled API/Worker/R2/SSE architecture, ADRs & failure-mode matrix |
| [03 — Data Model & Full API Contract](./docs/03-data-and-api.md) | Verified `v0.1` SQLite DDL, target `v1.0+` Postgres DDL with RLS, complete HTTP API reference & SSE/webhook contracts |
| [04 — Security, Hardening & Ops Runbook](./docs/04-security-and-ops.md) | DNS-rebinding/redirect SSRF gaps & 4-layer defenses, Turnstile/DoS controls, deployment topology, SLIs/SLOs & runbooks |
| [05 — Phased Implementation Roadmap](./docs/05-roadmap.md) | Phase 1–4 execution plan (queue/pool/SSRF/R2 -> auth/alerts/embedded probes -> Stripe/heartbeat -> multi-region/recipes) & verification gates |
| [06 — GTM, Pricing & Unit Economics](./docs/06-gtm-and-pricing.md) | Free / `$12` Indie / `$29` Team tiers, itemized COGS math (`>81%` gross margin), viral report/badge loops & 4-week launch plan |

### v0.1 Starter -> v1.0 Production Progression

1. **v0.1 Starter (Current):** Zero-dependency local Node `>=24` server (`node:sqlite`, synchronous `chromium.launch`, local `data/artifacts/`, `ENABLE_SCHEDULER=true` loop, `17/17` passing tests).
2. **Phase 1 (`v1.0-alpha`):** Decoupled Postgres `SKIP LOCKED` queue, pooled Playwright contexts, DNS-pinning + `page.route` + egress-firewalled worker SSRF protection, Cloudflare R2 storage, and `202` + SSE live progress.
3. **Phase 2 (`v1.0-ga`):** Workspace auth + Postgres RLS, Slack/Discord/Telegram/Email + HMAC alerts, 2-strike flap confirmation + recovery, and Stripe/LemonSqueezy/Razorpay embedded checkout probes.
4. **Phase 3–4 (`v1.5–v2.0`):** Payment webhook heartbeats, flat-rate Stripe billing quotas, US/EU/IN regional workers, and multi-step click recipes.

## License

MIT © 2026 Vamsi Krishna Chandaluri
