# 06 — GTM, Pricing, Unit Economics (COGS) & Launch Playbook

> **Scope Note:** `GET /api/badge/:monitorId.svg` and shareable `/report/:slug` links are **Shipped in v0.1 Starter**. Subscription tiers, quotas, R2 retention windows, and billing heartbeats are **Planned for v1.0 / v1.5** (Phase 3 in [05-roadmap.md](./05-roadmap.md)).

---

## 1. Flat-Rate Pricing Strategy

Per-run metered pricing (used by enterprise synthetic tools) punishes indie founders for monitoring frequently. CheckoutGuard uses **predictable flat-rate monthly tiers** aligned with customer revenue stage:

| Feature / Limit | **Free (`$0/mo`)** | **Indie (`$12/mo`)** | **Team (`$29/mo`)** |
| --- | --- | --- | --- |
| **Instant Audits (`POST /api/audits`)** | Unlimited (rate-limited + Turnstile) | Priority queue | Priority queue |
| **Active Monitors** | **1 monitor** | **10 monitors** | **50 monitors** |
| **Minimum Check Interval** | **60 minutes** (hourly) | **15 minutes** | **5 minutes** |
| **Regions** | 1 region (`us-east`) | 1 region (`us-east`) | **3 regions** (`us-east`, `eu-central`, `ap-south`) |
| **Alert Channels** | Shareable `/report/:slug` only | **Slack, Discord, Telegram, Email** + Webhook | All channels + **HMAC Webhooks** |
| **Flap Protection** | N/A | **2-strike confirmation + recovery** | **2-strike + regional consensus** |
| **Artifact Retention (R2)** | **7 days** (PNG screenshots) | **30 days** (PNG screenshots) | **90 days** (PNGs + **Playwright `.zip` traces**) |
| **Billing Webhook Heartbeat** | — | — | **Included** (`Stripe`, `Razorpay`, etc.) |
| **Embeddable Status Badge** | `"CheckoutGuard Verified"` SVG badge | Custom label SVG badge | Custom label SVG badge + Team seats |

---

## 2. Unit Economics & Monthly COGS Analysis

### Infrastructure Cost Baselines (v1.0 Target Stack)
1. **Playwright Worker Compute:** Dedicated **Hetzner CCX33** (`8` dedicated AMD EPYC vCPUs, `32 GB` RAM, `~$54/mo` including network/monitoring).
   - With pooled Chromium contexts (`ADR-001` in [02-architecture.md](./02-architecture.md)) and blocking redundant heavy media/analytics beacons during non-screenshot assets, `10` concurrent contexts average `5.5s` per dual-viewport audit (`~1.82` audits/sec = `4,712,000` audits/month theoretical ceiling).
   - At a conservative **`55%` sustained load factor** (headroom for bursts & recycling): **`2,590,000` audits/month** per `$54` node = **`$0.000021` per audit** (rounded up to **`$0.000022/audit`**; or `~1.0` vCPU-minute per `11` audits).
   - *Cloud fallback comparison:* On Fly.io / Railway (`~$0.000045/audit`), Indie gross margin remains `>82%`; Hetzner workers provide superior margin headroom for the `$29/mo` Team tier.
2. **Artifact Storage (`Cloudflare R2`):**
   - Storage: `$0.015 / GB-month` | Egress: **`$0.00`** | Class A Writes (`PUT`): `$4.50 / 1,000,000` | Class B Reads (`GET`): `$0.36 / 1,000,000`.
   - **Smart Artifact Persistence Policy:** Instead of uploading identical passing PNGs every 5 minutes, workers write PNGs on: (a) initial baseline run, (b) every hourly checkpoint, (c) every status transition (`pass -> fail`, `fail -> pass`, `warn`), and (d) manual instant audits. Playwright `.zip` traces (`~450 KB`) are uploaded on failures, warnings, manual runs, and daily Team spot-checks.
3. **Database & Pub/Sub:** Managed Postgres + Redis amortized across tenants (`~$60/mo` baseline supporting `500+` active workspaces -> `$0.15–$0.45/active workspace`).
4. **Payment Processing:** Stripe `2.9% + $0.30` per paid invoice (`$0.65` on `$12`; `$1.14` on `$29`).

### Monthly COGS Per Active User (Showing Both Typical Active & Quota Ceiling)

| Cost Component | **Free (`$0/mo`)** Typical (1 mon @ 60m) | **Indie (`$12/mo`)** Typical (6 mons @ 15m) | **Indie (`$12/mo`)** 100% Ceiling (10 mons @ 15m) | **Team (`$29/mo`)** Typical (18 mons @ 5m rotated across 3 regions) |
| --- | --- | --- | --- | --- |
| **Audits / Month** | `730` (`720` sched + `10` manual) | `17,280` | `28,800` | `155,520` (`18 × 8,640`) |
| **Playwright Compute (`$0.000022/audit`)** | `$0.02` | `$0.38` | `$0.63` | `$3.42` |
| **R2 Storage + Class A/B Ops (`$0` egress)** | `$0.01` (`7d` TTL) | `$0.04` (`30d` TTL) | `$0.06` (`30d` TTL) | `$0.30` (`90d` TTL + failure `.zip` traces) |
| **Managed Postgres + Redis Share** | `$0.02` | `$0.15` | `$0.15` | `$0.45` |
| **Email / Slack / Alert Egress** | `$0.00` | `$0.02` | `$0.02` | `$0.05` |
| **Stripe Fee (`2.9% + $0.30`)** | `$0.00` | `$0.65` | `$0.65` | `$1.14` |
| **Total Monthly COGS** | **`$0.05`** | **`$1.24`** | **`$1.51`** | **`$5.36`** |
| **Gross Profit ($)** | `-$0.05` (acquisition) | **`+$10.76`** | **`+$10.49`** | **`+$23.64`** |
| **Gross Margin (%)** | N/A | **`89.7%`** | **`87.4%`** | **`81.5%`** |

### Margin Guardrails at Max Team Ceiling
- Under **Regional Rotation** (each 5-min tick probes one of `us-east` -> `eu-central` -> `ap-south`, while simultaneous 3-region checks happen automatically on strike-1 verification or count as 3 of the 50 monitor-region slots), a rare `100%` maxed Team account (`50` monitor-region streams = `432,000` runs/mo) costs `~$11.80/mo` (`~59%` margin on that single power user) while blended Team cohort margin with average `12–18` active monitors remains **`81.5%–86.8%`**.
- **Free-Tier Subsidy Math:** At `$0.05/mo` per active Free user, `1` paying Indie user (`$10.76` gross profit) covers **`215` active Free users**. A modest `3%` Free-to-Paid conversion yields `>88%` blended platform gross margin.

---

## 3. Built-In Organic Distribution Loops

CheckoutGuard is architected so every product output spreads organically without paid ads:

### Loop 1: Zero-Friction Instant Audit -> Shareable `/report/:slug`
```mermaid
flowchart LR
    Post["Founder sees mobile checkout teardown post"] --> Landing["Pastes SaaS URL on / (No login)"]
    Landing --> Report["Receives score + mobile occlusion PNG at /report/:slug"]
    Report --> Share["Shares /report/:slug in Slack, Linear, Discord, or X"]
    Share --> Peers["Teammates & peer founders open report and click Run Your Own Audit"]
    Peers --> Convert["Converts to 1 free hourly monitor or $12/mo Indie plan"]
```
- Because `/` requires **zero signup** and generates an immediately linkable `/report/:slug` snapshot with concrete mobile `390×844` evidence, founders share broken audit reports directly inside engineering Slack channels and GitHub issues.

### Loop 2: Embeddable `"CheckoutGuard Verified"` Footer Badge (`/api/badge/:monitorId.svg`)
- Shipped in [src/server/badge.ts](../src/server/badge.ts) (`GET /api/badge/:monitorId.svg`).
- Free and paid users embed the live SVG status badge in their pricing page footer, status page, or GitHub `README.md`:
  - Hovering/clicking links back to the public verification page (`CheckoutGuard Verified · 100/100`), creating high-intent B2B SaaS impressions from buyers and competing founders checking out those SaaS products.

### Loop 3: `"I Audited 50 Indie SaaS Pricing Pages on Mobile"` Content Wedge
- Use CheckoutGuard's own Playwright runner to audit 50 public indie SaaS `/pricing` pages on `390×844` mobile and `1280×800` desktop.
- Publish anonymized aggregate breakdown + opt-in case studies (with anonymized or consented `/report/:slug` mobile occlusion screenshots showing chat widgets, sticky cookie bars, and broken Stripe scripts).
- Publish on X/Twitter, Hacker News (`Show HN`), Indie Hackers, and r/SaaS with a direct CTA: *"Check if your mobile buy button is covered right now — free, no login."*

---

## 4. 4-Week Launch & Validation Plan

| Week | Primary Focus | Concrete Execution | Success KPIs |
| --- | --- | --- | --- |
| **Week 1: Dogfood & Benchmarks** | Harden Phase 1 + run the 50-SaaS mobile benchmark | Deploy v1.0-alpha on Hetzner + R2 + Turnstile; audit 50 real SaaS pricing pages; personally DM founders whose mobile CTA failed with their `/report/:slug` link. | `50` real audits completed; `>= 5` founder replies confirming real bugs caught; `0` SSRF/OOM crashes. |
| **Week 2: Soft Launch & Badge Loop** | Ship Phase 2 (Auth + Slack/Discord + 2-strike + Embedded probes) | Launch `"I audited 50 indie SaaS pricing pages on mobile"` thread on X + Indie Hackers; onboard first 25 beta users onto Free & Indie monitors. | `500+` anonymous instant audits; `>= 40` Free monitors created; `>= 10` live footer/README SVG badges embedded. |
| **Week 3: Public Launch (`Show HN` / Product Hunt)** | Launch v1.0 publicly + Stripe billing (Phase 3) | Publish `Show HN` with live `/demo/broken-saas` interactive sandbox; activate `$12/mo` Indie & `$29/mo` Team checkout; reach out to micro-SaaS agencies. | `2,500+` instant audits; `>= 150` signups; `>= 15` paying Indie/Team customers (`$250+ MRR`); `p95 < 10s` audit latency. |
| **Week 4: Retention & Expansion** | Ship Stripe/Razorpay webhook heartbeat + review churn | Interview first 15 paying users; measure false-positive rate and alert-to-fix conversion; ship Phase 4 recipe early access for Team users. | `< 1%` false-positive alert rate; `>= 30` paying customers (`$500+ MRR`); `>= 4%` Instant Audit -> Monitor signup conversion. |

---

## North-Star Validation KPIs

1. **Activation Rate:** `%` of visitors landing on `/` who run at least 1 audit (`target >= 35%`, helped by instant `/demo/*` buttons and zero-login input).
2. **Viral Share Factor (`K`):** Average new audits triggered per shared `/report/:slug` or `/api/badge/:id.svg` impression (`target >= 0.25`).
3. **Signal Precision:** `%` of 2-strike monitor alerts acknowledged as genuine issues rather than false positives (`target >= 98%`).
4. **Free -> Paid Conversion:** `%` of active Free-monitor workspaces upgrading to Indie (`$12/mo`) or Team (`$29/mo`) within 30 days (`target >= 5%`).

---

## Related Documents

- [01 — Product Spec & User Flows](./01-product-spec.md)
- [02 — System Architecture, ADRs & Failure Modes](./02-architecture.md)
- [03 — Data Model & Full API Contract](./03-data-and-api.md)
- [04 — Threat Model, Security & Ops Runbook](./04-security-and-ops.md)
- [05 — Phased Implementation Roadmap](./05-roadmap.md)
