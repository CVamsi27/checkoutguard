# 04 — Threat Model, Hardening Checklist, Deployment Topology & Ops Runbook

> **Scope Note:** This document audits the real security boundaries present in **v0.1 Starter** (`src/server/auditor.ts`, `src/server/app.ts`, `src/server/static.ts`) and defines the mandatory hardening controls, deployment topology, SLIs/SLOs, and operational runbooks for **v1.0+ Public Production**.

---

## 1. Threat Model & v0.1 Gap Analysis

Running headless Chromium against arbitrary user-supplied URLs while also sending outbound webhook requests places CheckoutGuard in a high-risk security surface (SSRF, browser RCE/escape, resource exhaustion, and credential leakage).

### Threat 1: DNS-Rebinding & HTTP 30x Redirect SSRF

**Exact v0.1 Behavior (`src/server/auditor.ts` lines 187–226):**
- `validateTargetUrl(rawUrl, options)` validates:
  1. Scheme is strictly `http:` or `https:`.
  2. When `ALLOW_LOCALHOST_TARGETS=false` (remember: **default in v0.1 is `"true"` unless explicitly set to `"false"`**!), it blocks literal hostnames `localhost`, `*.localhost`, `*.local`, `*.internal`, and IPv4/IPv6 literals inside private/loopback/CGNAT/link-local/ULA/IPv4-mapped ranges (`0.0.0.0/8`, `10.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `::`, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:0:0/96`).
- **Three Real v0.1 Gaps:**
  1. **No DNS Resolution Check / DNS Rebinding Protection:** A hostname like `127.0.0.1.nip.io` or an attacker-controlled domain resolving to `169.254.169.254` or `127.0.0.1` passes `validateTargetUrl` because it is a hostname string, not an IP literal. Even if resolved once at API admission, a 0s-TTL DNS record can rebind between API check and Chromium navigation.
  2. **No Redirect or Subresource Interception in Chromium:** If `https://public-attacker.com/pricing` returns `HTTP 302 Location: http://169.254.169.254/latest/meta-data/` or executes `fetch("http://10.0.0.1:8080/admin")`, headless Chromium follows it because `validateTargetUrl` is never invoked inside Playwright's network stack.
  3. **Webhook Delivery Gap (`sendFailureAlert`):** `POST /api/monitors` validates `webhookUrl` at creation time in [src/server/app.ts](../src/server/app.ts), but `sendFailureAlert` in [src/server/auditor.ts](../src/server/auditor.ts) calls `fetch(webhookUrl)` without re-resolving DNS or blocking `3xx` redirects (`redirect: "error"` is not set).

**Required v1.0 Defense-in-Depth (4 Layers):**
1. **Pre-Resolved DNS Pinning (`src/server/ssrf.ts`):** Resolve all A/AAAA records via `dns.lookup(..., { all: true })` right before execution, reject if any returned IP is private/reserved, and pass Chromium `--host-resolver-rules` (or custom HTTP proxy) pinned to the validated IP.
2. **Playwright Network Interception:** Attach `await context.route("**/*", ...)` to reject any request whose scheme is not `http:`/`https:`, whose hostname resolves to private IP space, or whose redirect target attempts an internal IP.
3. **Egress-Firewalled Worker Subnet (Hard Network Boundary):** Run Playwright workers in an isolated subnet/network namespace with `nftables` / cloud firewall egress rules **dropping** all outbound packets to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `127.0.0.0/8`, `169.254.0.0/16`, `100.64.0.0/10`, `::1`, `fc00::/7`, and `fe80::/10`. For `sendFailureAlert`, use a validating `undici` dispatcher (`lookup` + `redirect: "error"`).
4. **Non-Root Seccomp Sandbox:** Drop all Linux capabilities (`--cap-drop=ALL`), run Chromium as non-root UID, and apply a strict seccomp profile.

### Threat 2: Public DoS & Abuse on `POST /api/audits`

**v0.1 Reality:** `POST /api/audits` has no authentication, no rate limit, and spawns a fresh headless Chromium synchronously on every request. Ten simultaneous requests can exhaust worker RAM/CPU or saturate downstream target sites (turning CheckoutGuard into an amplification proxy).

**v1.0 Mitigations:**
- **Cloudflare Turnstile Gate:** Require a valid Turnstile token on anonymous `POST /api/audits` requests from `/` (authenticated API/workspace callers bypass Turnstile via API key/session).
- **Sliding-Window Rate Limits:**
  - Per-IP: max `5` instant audits / 10 minutes (`20` / day).
  - Per-target-domain: max `3` unauthenticated audits / 5 minutes (prevents weaponizing CheckoutGuard to DoS a third-party SaaS site).
  - Deduplication cache: return recent cached public `share_slug` if the same URL + parameters were audited within `60s`.
- **Hard Cgroup & Execution Caps:** Limit each worker slot to `1 vCPU` / `1.5 GB RAM` via Docker/Fly/container cgroups, enforce a hard `20s` per-job timeout (`AbortController` + context/browser kill), and return `429` / `503` when queue depth exceeds capacity.

### Threat 3: Artifact & Data Privacy

**v0.1 Reality:** `audit_runs.target_url` and `network_failures_json` store raw URLs verbatim, and all `/report/:slug` pages and `/api/artifacts/:filename` PNGs are globally readable by anyone holding the slug or UUID filename.

**v1.0 Mitigations:**
- **URL & Header Redaction:** Before persisting `target_url` or `network_failures_json`, scrub sensitive query parameter values (`token`, `api_key`, `secret`, `auth`, `code`, `password`, `sig`, `session`) to `[REDACTED]`.
- **Private vs Public Reports:** Authenticated workspace monitor runs default to `is_public = false` (requiring workspace auth to view report & signed R2 artifact URLs), while anonymous instant audits or explicitly shared reports use `is_public = true` with unguessable slugs (`128-bit` entropy recommended in v1.0).
- **R2 Lifecycle Expiration:** Configure automatic R2 bucket lifecycle policies matching plan tiers: `7 days` (Free / anonymous), `30 days` (Indie), `90 days` (Team).

### Threat 4: Multi-Tenant Auth & Webhook Secret Security

**v0.1 Reality:** Single-tenant open instance (no login, `monitors.webhook_url` stored in plaintext SQLite).

**v1.0 Mitigations:**
- **Workspace Auth & Isolation:** HttpOnly/Secure/SameSite=Lax signed session cookies or JWTs paired with Postgres Row-Level Security (`app.workspace_id`) defined in [03-data-and-api.md](./03-data-and-api.md).
- **Encrypted Alert Channel Secrets:** Encrypt `alert_channels.config_encrypted` (Slack/Discord/Telegram webhook URLs & bot tokens) at rest using AES-256-GCM with an environment/KMS master key and key rotation ID.
- **HMAC-Signed Outgoing Webhooks:** Sign custom webhook deliveries with `X-CheckoutGuard-Timestamp` and `X-CheckoutGuard-Signature: t=<ts>,v1=<hmac_sha256>` so customer receivers can verify authenticity and reject replays older than 5 minutes.

### Threat Matrix Summary

| Threat | Severity | v0.1 State | v1.0 Required Control |
| --- | --- | --- | --- |
| DNS-rebinding / 30x SSRF | **Critical** | String-only IP check (`ALLOW_LOCALHOST_TARGETS` defaults `"true"`) | Pre-resolved DNS pinning + `page.route` + worker egress firewall + webhook redirect block |
| Anonymous `POST /api/audits` DoS | **High** | Unthrottled synchronous Chromium launch | Turnstile + IP/domain rate limits + 202 queue + 20s timeout + cgroups |
| Path traversal on artifacts / static | **Low (Mitigated)** | Protected by `ARTIFACT_BASENAME_RE` (`src/server/app.ts`) & path prefix check (`src/server/static.ts`) | Preserved + signed R2 URLs with `nosniff` |
| XSS in SVG badges | **Low (Mitigated)** | XML-escaped via `escapeXml` in `src/server/badge.ts` | Preserved + strict CSP on SVG responses |
| Sensitive query params in artifacts | **Medium** | Stored verbatim in SQLite | Query parameter redaction + private workspace reports + R2 TTLs |
| Plaintext webhook URLs & no auth | **High** | Single-tenant open app | Session auth + Postgres RLS + AES-256-GCM encrypted channels + HMAC alerts |

---

## 2. Hardening Checklist

### Self-Hosted v0.1 Production Deployment Checklist
- [ ] Set `ALLOW_LOCALHOST_TARGETS="false"` in production environment variables.
- [ ] Set `HOST="127.0.0.1"` behind a TLS-terminating reverse proxy (Caddy/Nginx) and restrict `/monitors` and `POST/DELETE /api/monitors*` behind Basic Auth or Tailscale/VPN if single-tenant.
- [ ] Set `ENABLE_SCHEDULER="true"` only on one instance (`1` replica) so `inFlightMonitors` is authoritative.
- [ ] Back up `data/checkoutguard.db` using `sqlite3 ... ".backup"` or Litestream.

### v1.0 Multi-Tenant SaaS Launch Checklist
- [ ] Worker subnet `nftables` / cloud egress firewall drops RFC1918, loopback, link-local/`169.254.169.254`, CGNAT, and ULA CIDRs; verified by automated SSRF test suite.
- [ ] Non-root worker container (`USER pwuser`), `--cap-drop=ALL`, seccomp enabled, `/dev/shm` sized (`--shm-size=1gb`) or `--disable-dev-shm-usage`.
- [ ] Cloudflare Turnstile + IP/domain sliding-window rate limits active on `POST /api/audits`.
- [ ] Postgres RLS policies enabled and verified with cross-tenant integration tests.
- [ ] AES-256-GCM key configured for `alert_channels`; webhook dispatcher enforces `redirect: "error"` and HMAC signatures.
- [ ] R2 bucket lifecycle rules verified (`7d` / `30d` / `90d`).

---

## 3. Production Deployment Topology

```mermaid
flowchart TD
    Users["Users & Webhook Consumers"] --> CF["Cloudflare (DNS, TLS, WAF, Turnstile)"]
    CF --> Web["API Replicas (2x Fly.io / Railway / Hetzner Containers)"]
    Web --> PG[("Managed Postgres (Primary + PITR Backups)")]
    Web --> Redis["Redis (Rate Limits + SSE Pub/Sub)"]
    Web --> R2["Cloudflare R2 (Artifacts + Traces)"]
    Workers["Isolated Worker Pool (Hetzner / Fly Machines, Egress-Firewalled)"] --> PG
    Workers --> Redis
    Workers --> R2
    Workers -->|"Filtered Public HTTPS"| Targets["External SaaS Pricing & Checkout Pages"]
```

### Recommended Deployment Profiles

| Option | Best Stage | Estimated Infra Baseline | Notes |
| --- | --- | --- | --- |
| **Hetzner Cloud Docker Compose** | Indie SaaS launch (`0–500` paid users) | 1x CX22 API/DB/Redis (`~$5/mo`) + 1x CCX23/33 dedicated Worker (`~$24–$48/mo`) + Cloudflare R2 | Best CPU/$ economics for Playwright Chromium; apply UFW/`nftables` `DOCKER-USER` egress firewall on worker host. |
| **Fly.io (API + Worker Machine Group + Managed Postgres)** | Multi-region US/EU/IN (Phase 4) | 2x `shared-cpu-1x` API + regional `performance-2x` workers (`iad`, `fra`, `bom`) + Managed PG + R2 | Native regional placement (`region` column) and fast Flycast private networking. |
| **Railway (Web + Worker + Postgres)** | Fast initial prototype / staging | 1x API service + 1x Worker service + Postgres + R2 | Simple Git push deploys; watch egress/RAM pricing at higher monitor volume. |

---

## 4. SLIs, SLOs & Operational Runbooks

### Service Level Indicators & Objectives (v1.0)

| SLI | Target SLO | Measurement |
| --- | --- | --- |
| **API Availability (`/api/health`, `/api/reports/:slug`, `/api/badge/:id.svg`)** | `99.9%` monthly | Synthetic HTTP probe every 60s |
| **Instant Audit Queue Dispatch Latency** | `p95 < 2.0s` (queued -> `desktop_started`) | `audit_runs.started_at - created_at` |
| **Audit Completion Latency** | `p95 < 10.0s`, hard cap `20.0s` | `audit_runs.completed_at - started_at` |
| **Scheduled Monitor Dispatch Drift** | `p95 < 30s` past scheduled slot | `started_at - scheduled_for` |
| **Confirmed Alert Delivery Latency** | `p95 < 15s` after 2nd-strike failure | `alert_deliveries.created_at - strike2_completed_at` |

### Runbook 1: SQLite (v0.1) & Postgres (v1.0) Backup and Recovery
- **v0.1 SQLite:** Because `data/checkoutguard.db` runs in `WAL` mode, **never** copy only `.db` while live without checkpointing. Run safe online backup:
  ```bash
  sqlite3 data/checkoutguard.db ".backup '/backups/checkoutguard-$(date +%F-%H%M).db'"
  ```
  Verify integrity via `sqlite3 /backups/... "PRAGMA integrity_check;"`.
- **v1.0 Postgres:** Enable continuous WAL archiving (Point-in-Time Recovery, 7–30 day window) plus daily `pg_dump --schema-only` validation. Test restore quarterly onto staging and run `npm test` smoke queries.

### Runbook 2: Playwright & Chromium Zero-Downtime Upgrades
1. Pin exact Playwright version in `package.json` (`1.63.0` currently) and matching official container base image (`mcr.microsoft.com/playwright:v1.63.0-noble`).
2. Build candidate worker image in CI and execute verification against `/demo/healthy-saas` (must score `>= 90`, `pass`) and `/demo/broken-saas` (must score `< 70`, `fail`, detect `#mobile-promo-overlay` and HTTP `500` checkout).
3. Roll worker pool 50% at a time; drain in-flight jobs (`SIGTERM` waits up to `25s` before closing pooled browsers) so zero queued jobs are orphaned.
4. If failure rate spikes >2% post-upgrade, re-point worker image tag to previous digest immediately.

### Runbook 3: Incident Triage (Stuck Jobs / Worker OOM / Abuse Spike)
- **Stuck Jobs:** In v1.0, a sweeper job runs every `60s` marking any `audit_runs` row stuck in `job_status = 'running'` with `started_at < now() - interval '60 seconds'` back to `queued` (max 1 retry) or `failed` (`"Worker timeout exceeded"`). In v0.1, restarting the server clears the in-memory `inFlightMonitors` `Set`.
- **Worker OOM Spike:** Inspect container RSS (`docker stats` / Fly metrics), lower `MAX_CONCURRENT_CONTEXTS` env var, recycle worker containers, and check `audit_runs` for single domains consuming disproportionate duration (`duration_ms > 15000`).
- **Anonymous `POST /api/audits` Abuse:** Tighten edge rate limit on Cloudflare WAF, enforce Turnstile `strict` mode, or temporarily disable anonymous audits while keeping scheduled customer monitor workers unaffected on separate queues/priorities.

---

## Related Documents

- [02 — System Architecture, ADRs & Failure Modes](./02-architecture.md)
- [03 — Data Model & Full API Contract](./03-data-and-api.md)
- [05 — Phased Implementation Roadmap](./05-roadmap.md)
