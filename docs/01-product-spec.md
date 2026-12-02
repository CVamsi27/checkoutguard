# 01 — Product Specification, Personas, Competitive Wedge & User Flows

> **Scope Note (v0.1 Starter vs Planned Roadmap):** CheckoutGuard `v0.1.0` ships today as a functional single-node Playwright + Hono + `node:sqlite` + React 19 starter. Throughout this document, capabilities that are **Shipped in v0.1 Starter** are explicitly separated from capabilities **Planned for v1.0 / v1.5 / v2.0**.

---

## 1. Executive Summary & Problem Statement

Standard uptime monitors answer the wrong question for revenue teams: they ask *"Did `GET /pricing` return HTTP `200`?"*

Modern SaaS pricing and checkout pages routinely return `200 OK` from a CDN edge cache while being **completely unable to take a customer's money**:
- A missing `STRIPE_PUBLISHABLE_KEY` or broken bundle throws `console.error` and leaves the upgrade button inert.
- A pricing config API returns HTTP `500`, hiding plan amounts or locking checkout triggers.
- A cookie consent modal, Intercom/Crisp chat bubble, or promotional banner renders fine on `1280×800` desktop but covers the entire primary CTA on `390×844` mobile.
- A third-party checkout handoff (`checkout.stripe.com`, `lemonsqueezy.com`, `checkout.paddle.com`, `api.razorpay.com`, `checkout.dodopayments.com`) breaks via bad price ID, expired payment link, or HTTP `500`.

**CheckoutGuard** is a synthetic revenue-path and checkout flow monitor built around a zero-code, billing-aware Playwright probe. Instead of writing and maintaining brittle E2E scripts, users paste a pricing or product URL and immediately verify availability, runtime JS errors, network health, desktop and mobile `elementFromPoint` CTA clickability, pricing visibility, and live checkout handoff.

---

## 2. Capability Matrix: Shipped in v0.1 vs Planned

| Capability | Shipped in v0.1 Starter | Planned (v1.0 / v1.5 / v2.0) |
| --- | --- | --- |
| **No-login Instant Audit** | Synchronous `POST /api/audits` running headless Chromium on Desktop (`1280×800`) and Mobile (`390×844`) | **v1.0:** Async `202` queue + live SSE progress stream (`GET /api/audits/:id/stream`) + Turnstile abuse protection |
| **6-Check Revenue Rubric (`0–100`)** | Availability (`20`), Console/Network (`20`), Desktop CTA (`15`), Mobile CTA & Occlusion (`15`), Pricing (`10`), Checkout Handshake (`20`) | **v1.0:** Expanded embedded checkout iframe/overlay probes (Stripe Embedded, LemonSqueezy overlay, Razorpay modal) |
| **Shareable Diagnostic Reports** | Permanent `/report/:slug` permalink with PNG screenshots, console logs, and network failures | **v1.0:** R2 object storage, downloadable Playwright `.zip` traces, optional private workspace reports |
| **Demo Sandbox Targets** | Built-in `/demo/healthy-saas`, `/demo/checkout`, `/demo/broken-saas`, `/demo/api/pricing-config`, `/demo/broken-checkout` | **v1.0:** Retained as public interactive sandbox & CI smoke targets |
| **Scheduled Monitors** | `monitors` table in `node:sqlite`, manual `POST /api/monitors/:id/run`, opt-in 60s `setInterval` scheduler (`ENABLE_SCHEDULER=true`) | **v1.0:** Multi-worker Postgres `SKIP LOCKED` / Redis queue, 2-strike flap protection, `PATCH /api/monitors/:id` |
| **Alerting** | Single webhook `POST` on `fail` status (not sent on `warn`) stored in `alert_deliveries` | **v1.0:** Slack, Discord, Telegram, Email, recovery alerts, cooldowns, HMAC-signed payloads |
| **Status Badges** | Live XML-escaped SVG badge at `GET /api/badge/:monitorId.svg` (`Cache-Control: no-cache, max-age=0`) | **v1.5:** Custom badge themes & public Verified Directory / Report Gallery |
| **Billing Fulfillment Correlation** | Not implemented | **v1.5:** Payment Webhook Heartbeat (`POST /api/billing-heartbeats/:provider`) for Stripe & Razorpay |
| **Multi-Region & Multi-Step Flows** | Single-process local execution, single click probe | **v2.0:** US/EU/IN worker regions & multi-step click recipes (`pricing -> modal -> signup -> checkout`) |

---

## 3. Target Personas

### Persona 1: Indie SaaS Founder ("Solo / Two-Person Builder")
- **Profile:** Ships frequently (often daily) on Next.js, Remix, or Vite + Stripe/LemonSqueezy/Dodo Payments; zero dedicated QA engineers.
- **Core Pain:** A CSS tweak, consent script, or env var mismatch breaks mobile checkout over the weekend and costs days of ad spend or Product Hunt traffic before a user DMs them.
- **Trigger Event:** Deploying a pricing page redesign, changing Stripe Price IDs, or noticing a sudden unexplained drop in checkout sessions.
- **Job To Be Done:** *"Tell me within 15 minutes if anyone on desktop or phone gets blocked before reaching Stripe, and show me a screenshot of what blocked them."*
- **Plan Fit:** **Free** (instant audits + 1 hourly monitor + footer badge) -> **Indie ($12/mo)**.

### Persona 2: Micro-SaaS & Agency Maintainer
- **Profile:** Manages 5–30 client landing pages, SaaS boilerplates, or digital storefront funnels across different domains and payment providers.
- **Core Pain:** Enterprise synthetic tools charge per-check or per-seat (`$50–$300+/mo`) and require authoring/maintaining Playwright code for every client funnel.
- **Trigger Event:** Client reports *"the buy button doesn't work on iPhone"* after a marketing widget or tag manager script update.
- **Job To Be Done:** *"Monitor 10–50 client money paths from one dashboard with zero test scripts and send clients a clean report link or Verified badge."*
- **Plan Fit:** **Indie ($12/mo)** or **Team ($29/mo)**.

### Persona 3: Head of Growth / Product Engineer
- **Profile:** Owns paid acquisition -> `/pricing` -> checkout conversion rate on a seed/Series A SaaS team.
- **Core Pain:** Marketing tools (cookie banners, NPS popups, Intercom launchers, promo bars) are injected outside the main app deploy cycle and silently occlude mobile CTAs.
- **Trigger Event:** Mobile conversion rate drops 40% while desktop stays flat and server logs show zero 5xx errors.
- **Job To Be Done:** *"Verify mobile (`390×844`) CTA hit-testing via `elementFromPoint`, confirm advertised prices match expected copy, and correlate frontend readiness with billing webhook health."*
- **Plan Fit:** **Team ($29/mo)** (5-minute checks, 3 regions, 90-day Playwright traces, webhook heartbeat).

---

## 4. Competitive Positioning & Wedge

### Competitive Comparison Matrix

| Dimension | CheckoutGuard | UptimeRobot | Better Stack | Checkly | Datadog Synthetics | PageCrawl.io |
| --- | --- | --- | --- | --- | --- | --- |
| **Primary Wedge** | Zero-code billing & checkout flow monitoring | Commodity HTTP/ping uptime | Uptime + incident management & status pages | Code-first Playwright monitoring for DevOps | Enterprise observability & browser synthetics | Visual/text webpage change detection |
| **Setup Effort** | Zero-code: paste URL (optional CTA, price, checkout host) | Zero-code URL | Zero-code URL (or custom Playwright script on paid tiers) | Write & maintain JS/TS Playwright test suites | Record/configure multi-step browser tests + enterprise setup | Zero-code URL + CSS selector |
| **Mobile CTA Occlusion (`elementFromPoint`)** | Native in every audit (`390×844` + `hasTouch: true`) | None | Only if hand-coded in custom Playwright | Only if hand-coded in Playwright | Manual custom assertions | None (screenshot diff only) |
| **Billing-Host Handshake Probe** | Automatic CTA click + popup/navigation + billing host allowlist | None | None | Manual script per site | Manual script per site | None |
| **Console & Network Error Capture** | Included on every run (desktop + mobile) | None | Custom scripts only | Included in Playwright checks | Included | Limited |
| **Entry Friction** | No-login Instant Audit + shareable `/report/:slug` | Account required | Account required | Account + CLI/script required | Enterprise sales / trial + complex setup | Account required |
| **Pricing Model** | Flat indie tiers: Free / `$12/mo` / `$29/mo` | Free / tiered monitors (`$7–$54+/mo`) | Free / per-responder + add-ons (`$29+/mo`) | Usage-based per 10k browser runs (`$40–$80+/mo`) | Per-test-run & per-host (`$12+` per 1k browser runs + APM) | Tiered page checks (`$8–$99/mo`) |

### Why CheckoutGuard Wins Its Wedge
1. **Zero-code vs DIY Playwright (Checkly / Datadog):** Indie founders and growth teams do not want to maintain CSS selectors and Playwright CI pipelines just to know whether their Stripe button works on an iPhone. CheckoutGuard runs a deterministic 6-check revenue heuristic out of the box.
2. **Actionable Revenue Semantics vs Generic Ping (UptimeRobot / Better Stack):** HTTP `200` monitors miss client-side crashes, failed `/api/pricing` fetches, hidden mobile overlays, and broken Stripe Price IDs. CheckoutGuard captures the exact DOM element occluding the button (e.g., `#mobile-promo-overlay`) and verifies the checkout handoff status code.
3. **Flat Indie Pricing vs Metered Run Billing:** Running a real browser every 5–15 minutes creates bill anxiety on per-1,000-run pricing. CheckoutGuard prices cleanly per tier (`Free`, `$12/mo`, `$29/mo`) as detailed in [06-gtm-and-pricing.md](./06-gtm-and-pricing.md).

---

## 5. Deterministic Scoring Specification (Shipped in v0.1)

Implemented in `computeAuditSummary` and `runMoneyPathAudit` inside [src/server/auditor.ts](../src/server/auditor.ts) and typed in [src/shared/types.ts](../src/shared/types.ts):

| Check ID | Label | Weight (`pass`) | `warn` Score | `fail` Score | Critical Check? | Evaluation Logic |
| --- | --- | --- | --- | --- | --- | --- |
| `availability` | Page Availability | `20` | `10` | `0` | **Yes** | Main document HTTP status `< 400` and `domcontentloaded` succeeds within `15000ms` default timeout. |
| `console_network` | Console & Network Health | `20` | `10` | `0` | No | Captures uncaught `pageerror`, `console.error`, `requestfailed`, and responses `>= 400` across desktop and mobile (ignores `/favicon.ico` `404`/failure). Any non-zero count fails (`0` pts). |
| `cta_desktop` | Desktop CTA Visibility | `15` | `7` | `0` | **Yes** | Matches `ctaText` or `/checkout\|subscribe\|buy\|get started\|upgrade\|start/i`, verifies computed visibility, scrolls into center, verifies `elementFromPoint` on `1280×800`. |
| `cta_mobile` | Mobile CTA & Occlusion (390x844) | `15` | `7` | `0` | **Yes** | Repeats inspection on `390×844` (`hasTouch: true`). Fails immediately if missing, hidden, outside viewport, or occluded by another element. |
| `pricing` | Pricing Visibility | `10` | `5` | `0` | No | If `expectedPrice` is provided: `pass` on both viewports, `warn` on one, `fail` on neither. If omitted: `pass` and extracts currency strings (`$`, `€`, `£`). |
| `checkout_handshake` | Checkout Handshake Probe | `20` | `10` | `0` | **Yes** | Clicks `[data-cg-target="1"]` on desktop, awaits navigation or popup up to `3500ms`, fails on HTTP `>= 400`, passes if destination matches `expectedCheckoutHost`, `/demo/checkout`, or `KNOWN_BILLING_HOSTS` (`checkout.stripe.com`, `buy.stripe.com`, `lemonsqueezy.com`, `checkout.paddle.com`, `api.razorpay.com`, `checkout.dodopayments.com`), otherwise warns. |

**Overall Rollup Rule:**
- `fail` if any **Critical Check** (`availability`, `cta_desktop`, `cta_mobile`, `checkout_handshake`) has status `"fail"`, OR total `score < 70`.
- `warn` else if any check is `"fail"` or `"warn"`, OR `score < 90`.
- `pass` otherwise (`90–100` with no failing or warning checks).

---

## 6. Detailed User Flows

### Flow 1: Instant Audit (No-Login Viral Entry + Shareable `/report/:slug`)

**Shipped in v0.1 Starter:** The user lands on `/` (`InstantAuditPage` in [src/client/App.tsx](../src/client/App.tsx)), pastes a URL (or clicks **Audit Healthy Demo** / **Audit Broken Demo**), and submits `POST /api/audits`. The server validates the URL, runs Playwright synchronously, saves desktop/mobile PNGs to `data/artifacts/`, inserts a row in `audit_runs` with a 6-byte `base64url` `share_slug`, and returns HTTP `201`. Clicking **Copy Shareable Report Link** or **Open Report Page** navigates to `/report/:slug` (`GET /api/reports/:slug`).

**Planned for v1.0:** `POST /api/audits` passes Cloudflare Turnstile + rate limiting, enqueues an async job returning `202 Accepted`, and the browser streams live step events over `GET /api/audits/:id/stream` (SSE).

```mermaid
sequenceDiagram
    actor U as "User (No Login)"
    participant UI as "React SPA (/ and /report/:slug)"
    participant API as "Hono API (src/server/app.ts)"
    participant PW as "Playwright Runner (auditor.ts)"
    participant DB as "SQLite / Disk Artifacts"

    U->>UI: Enter pricing URL or click Demo button
    UI->>API: POST /api/audits (url, ctaText, expectedPrice, expectedCheckoutHost)
    API->>API: validateTargetUrl(rawUrl)
    alt Invalid URL or blocked private host
        API-->>UI: HTTP 400 JSON error
    else Valid target URL
        API->>PW: runMoneyPathAudit (v0.1 sync / v1.0 queued via 202 + SSE)
        PW->>PW: Desktop 1280x800 load, screenshot, inspect, click CTA probe
        PW->>PW: Mobile 390x844 load, screenshot, elementFromPoint check
        PW-->>API: AuditRun (6 checks, score, consoleErrors, networkFailures)
        API->>DB: INSERT audit_runs + PNGs (desktop/mobile)
        API-->>UI: HTTP 201 AuditRun (with shareSlug)
        UI->>U: Render score, checks, diagnostics, screenshots
        U->>UI: Open or share /report/:slug
        UI->>API: GET /api/reports/:slug
        API-->>UI: HTTP 200 AuditRun snapshot
    end
```

### Flow 2: Scheduled Money-Path Monitor

**Shipped in v0.1 Starter:** Users open `/monitors` (`MonitorsPage` in [src/client/App.tsx](../src/client/App.tsx)), create a monitor via `POST /api/monitors` (`name`, `url`, `ctaText`, `expectedPrice`, `expectedCheckoutHost`, `intervalMinutes` clamped `1–10080`, `webhookUrl`), trigger checks on demand via `POST /api/monitors/:id/run`, or enable background polling with `ENABLE_SCHEDULER=true` (60s `setInterval` in [src/server/index.ts](../src/server/index.ts)). When `savedRun.status === "fail"` and `webhookUrl` is set, `executeMonitorRun` sends a JSON POST and records the result in `alert_deliveries`.

**Planned for v1.0:** Workspace-scoped monitors, Postgres `SKIP LOCKED` worker dispatch, **2-strike flap confirmation** (requiring two consecutive failures before dispatching alerts), cooldown suppression, recovery notifications (`resolved`), and multi-channel routing (Slack, Discord, Telegram, Email).

```mermaid
flowchart TD
    A["Scheduler Tick (v0.1: 60s setInterval / v1.0: Enqueue Cron)"] --> B{"Interval elapsed and not in-flight?"}
    B -- "No" --> A
    B -- "Yes" --> C["Execute Playwright Audit (Desktop + Mobile + Handshake)"]
    C --> D["Persist audit_runs + Update monitors (status, last_score, last_run_at)"]
    D --> E{"Run status == fail?"}
    E -- "No (pass or warn)" --> F["v1.0: Reset consecutive_failures; send recovery alert if previously failing"]
    E -- "Yes" --> G["v0.1: Immediate webhook POST if webhookUrl set"]
    G --> H["v1.0: Increment consecutive_failures; notify channels if >= 2 and outside cooldown"]
    H --> I["Record row in alert_deliveries"]
```

### Flow 3: Embedded Checkout & Overlay Detection

A major design constraint in real SaaS checkouts is that not every checkout performs a full-page redirect (`checkout.stripe.com`) or `window.open` popup. Three widespread patterns keep the user on the same URL:
1. **Stripe Embedded Checkout:** Mounts an iframe (`iframe[src*="checkout.stripe.com"]` or Stripe Elements container) inside the page or modal.
2. **LemonSqueezy Overlay:** Injects `.lemonsqueezy-overlay` / `iframe[src*="lemonsqueezy.com"]` over the pricing page.
3. **Razorpay Modal:** Injects `.razorpay-container` / `iframe[src*="api.razorpay.com"]` over the current document.

**How v0.1 handles this today:**
- `inspectViewportCtaAndPricing` checks desktop (`1280×800`) and mobile (`390×844`) visibility and runs `document.elementFromPoint(cx, cy)` at the CTA center. If any banner/widget/modal covers the CTA *before* clicking (such as `#mobile-promo-overlay` on `/demo/broken-saas`), `cta_desktop` or `cta_mobile` fails immediately and reports the exact CSS selector (`tag#id.class`) of the occluding element.
- When `probeCheckoutClick` clicks the desktop CTA (`[data-cg-target="1"]`), it waits up to `3500ms` for either a main-frame navigation response (`navResponse`), a popup (`context.on("page")`), or a URL change (`page.url() !== initialUrl`). If an embedded modal opens without changing the URL, v0.1 currently returns `status: "warn"` (`"CTA clicked without full navigation or popup"`).

**Planned for v1.0 (`src/server/probes/embedded-checkout.ts`):**
After clicking `[data-cg-target="1"]`, if no navigation or popup occurs, the probe will inspect DOM mutations, newly attached iframes, and XHR/fetch session creation calls (`POST /api/*checkout*`, `api.stripe.com`, `api.lemonsqueezy.com`, `api.razorpay.com`) to classify Stripe Embedded Checkout, LemonSqueezy overlay, and Razorpay modal handoffs as full `pass` (`20/20`) instead of `warn`, while failing if the iframe fails to mount or returns `>= 400`.

```mermaid
flowchart LR
    Start["Click Desktop CTA (data-cg-target=1)"] --> Wait["Wait up to 3.5s for nav, popup, or DOM mutation"]
    Wait -->|"Popup opened"| CheckPopup["Verify popup HTTP < 400 + host allowlist"]
    Wait -->|"Main frame navigated"| CheckNav["Verify destination HTTP < 400 + host allowlist"]
    Wait -->|"Same URL (v0.1: warn)"| Embedded["v1.0: Inspect mounted checkout iframe / modal"]
    Embedded -->|"Stripe Embedded / LemonSqueezy / Razorpay iframe HTTP < 400"| Pass["checkout_handshake = pass (20 pts)"]
    Embedded -->|"No modal, dead click, or iframe error"| Fail["checkout_handshake = fail (0 pts)"]
```

### Flow 4: Payment Webhook Heartbeat (**Planned for v1.5 / Phase 3**)

Frontend checkout availability is only half the money path: a pricing page can hand off cleanly to Stripe while the customer's webhook fulfillment endpoint (`POST /api/webhooks/stripe` -> database plan upgrade) is silently returning `500` or failing signature verification.

**Planned v1.5 Flow:**
1. Workspace configures a signed billing heartbeat endpoint (`POST /api/billing-heartbeats/:provider`) or connects Stripe/Razorpay webhook forwarding.
2. CheckoutGuard records `last_event_at`, event type (`checkout.session.completed`, `invoice.paid`, `payment.captured`), and downstream fulfillment status in `billing_heartbeats`.
3. If frontend synthetic probes detect broken checkout OR webhook fulfillment heartbeat goes stale beyond expected traffic cadence / reports `5xx` delivery failures, CheckoutGuard correlates both signals into a unified incident timeline.

```mermaid
sequenceDiagram
    participant Pay as "Stripe / Razorpay"
    participant App as "Customer Billing Webhook"
    participant CG as "CheckoutGuard Heartbeat API (v1.5)"
    participant Alert as "Alert Engine"

    Pay->>App: checkout.session.completed
    Pay->>CG: Mirrored / Heartbeat event (POST /api/billing-heartbeats/:provider)
    CG->>CG: Verify signature & record billing_heartbeats row
    Note over CG: Scheduled Synthetic Audit runs in parallel
    alt Synthetic pass AND Webhook stale/failing
        CG->>Alert: Warn: Checkout UI up, billing fulfillment stalled
    else Synthetic fail AND Webhook stops
        CG->>Alert: Critical: Full revenue outage corroborated
    end
```

---

## 7. Explicit Non-Goals

To preserve safety, reliability, and a sharp product focus, CheckoutGuard explicitly **will not**:
1. **Submit real or test credit card details against live production checkouts:** Doing so risks real charges, corrupts customer billing analytics, violates PCI boundaries, and triggers Stripe Radar / fraud rate limits.
2. **Compete as a full-stack APM, log management, or RUM tool:** CheckoutGuard monitors synthetic revenue paths, not backend distributed traces or arbitrary telemetry streams.
3. **Bypass CAPTCHAs, Cloudflare Turnstile, or bot-mitigation challenges:** If a pricing page hard-blocks headless Chromium behind a human challenge, CheckoutGuard reports the block transparently rather than attempting evasion (see [04-security-and-ops.md](./04-security-and-ops.md)).
4. **Act as a generic pixel-diff screenshot tool for every marketing page:** Screenshots exist as diagnostic proof for revenue-path checks (`availability`, `cta_desktop`, `cta_mobile`, `pricing`, `checkout_handshake`), not arbitrary visual regressions.

---

## Related Documents

- [02 — System Architecture, ADRs & Failure Modes](./02-architecture.md)
- [03 — Data Model & Full API Contract](./03-data-and-api.md)
- [04 — Threat Model, Security & Ops Runbook](./04-security-and-ops.md)
- [05 — Phased Implementation Roadmap](./05-roadmap.md)
- [06 — GTM, Pricing & Unit Economics](./06-gtm-and-pricing.md)
