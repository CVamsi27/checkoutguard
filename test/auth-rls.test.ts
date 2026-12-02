import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { serve, type ServerType } from "@hono/node-server";
import type {
  AlertChannelPublicView,
  AuthMeResponse,
  Monitor,
} from "../src/shared/types.ts";
import { createApp } from "../src/server/app.ts";
import {
  requestMagicLink,
  resolveSession,
  revokeSession,
  verifyMagicLink,
} from "../src/server/auth.ts";
import { createBrowserPool, type BrowserPool } from "../src/server/browser-pool.ts";
import {
  decryptChannelConfig,
  encryptChannelConfig,
  maskChannelConfig,
  resolveMasterKey,
  signAlertWebhook,
  verifyAlertWebhookSignature,
} from "../src/server/crypto.ts";
import {
  createDatabase,
  getAlertDeliveryByRunId,
  getAuditRunById,
  getMonitorById,
} from "../src/server/db.ts";
import { createAuditQueue, type AuditQueue } from "../src/server/queue.ts";
import { createLocalArtifactStorage } from "../src/server/storage.ts";

async function authenticateUser(
  baseUrl: string,
  email: string,
  name: string,
): Promise<{ cookie: string; me: AuthMeResponse }> {
  const linkRes = await fetch(`${baseUrl}/api/auth/request-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name }),
  });
  assert.equal(linkRes.status, 200);
  const linkJson = (await linkRes.json()) as { ok: boolean; devToken?: string };
  assert.equal(linkJson.ok, true);
  assert.ok(linkJson.devToken);

  const verifyRes = await fetch(`${baseUrl}/api/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: linkJson.devToken }),
  });
  assert.equal(verifyRes.status, 200);
  const setCookie = verifyRes.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.ok(setCookie.includes("checkoutguard_session="));
  assert.ok(setCookie.includes("HttpOnly"));
  assert.ok(setCookie.includes("SameSite=Lax"));
  assert.ok(setCookie.includes("Path=/"));

  const cookie = setCookie.split(";")[0];
  const meRes = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { cookie },
  });
  assert.equal(meRes.status, 200);
  const me = (await meRes.json()) as AuthMeResponse;
  return { cookie, me };
}

describe("Envelope Crypto, Masking & HMAC Webhook Signing", () => {
  it("encrypts and decrypts alert channel secrets with AES-256-GCM AAD binding", () => {
    const keyHex = crypto.randomBytes(32).toString("hex");
    const secretConfig = {
      webhookUrl: "https://hooks.slack.com/services/T123/B456/SuperSecretTokenABCD",
    };

    const encrypted = encryptChannelConfig(
      secretConfig,
      "ws-alpha",
      "ch-1",
      keyHex,
    );
    assert.ok(!encrypted.includes("SuperSecretTokenABCD"));

    const decrypted = decryptChannelConfig<typeof secretConfig>(
      encrypted,
      "ws-alpha",
      "ch-1",
      keyHex,
    );
    assert.deepEqual(decrypted, secretConfig);

    // Wrong workspaceId or channelId AAD must fail GCM tag verification
    assert.throws(() =>
      decryptChannelConfig(encrypted, "ws-beta", "ch-1", keyHex),
    );
    assert.throws(() =>
      decryptChannelConfig(encrypted, "ws-alpha", "ch-2", keyHex),
    );

    // Tampered ciphertext must fail
    const parsed = JSON.parse(encrypted) as Record<string, string>;
    parsed.ciphertext = `${parsed.ciphertext.slice(0, -2)}AA`;
    assert.throws(() =>
      decryptChannelConfig(JSON.stringify(parsed), "ws-alpha", "ch-1", keyHex),
    );
  });

  it("enforces CHECKOUTGUARD_MASTER_KEY_V1 in production and falls back deterministically in dev", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevMasterKey = process.env.CHECKOUTGUARD_MASTER_KEY_V1;
    try {
      delete process.env.CHECKOUTGUARD_MASTER_KEY_V1;
      process.env.NODE_ENV = "test";
      const k1 = resolveMasterKey();
      const k2 = resolveMasterKey();
      assert.equal(k1.length, 32);
      assert.deepEqual(k1, k2);

      process.env.NODE_ENV = "production";
      assert.throws(() => resolveMasterKey(), /CHECKOUTGUARD_MASTER_KEY_V1/);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevMasterKey === undefined) delete process.env.CHECKOUTGUARD_MASTER_KEY_V1;
      else process.env.CHECKOUTGUARD_MASTER_KEY_V1 = prevMasterKey;
    }
  });

  it("masks Slack, Discord, Telegram, Email, and Webhook secrets cleanly", () => {
    const slackMasked = maskChannelConfig("slack", {
      webhookUrl: "https://hooks.slack.com/services/T000/B000/SECRETABCD",
    });
    assert.equal(slackMasked, "https://hooks.slack.com/services/••••ABCD");
    assert.ok(!slackMasked.includes("SECRET"));

    const discordMasked = maskChannelConfig("discord", {
      webhookUrl: "https://discord.com/api/webhooks/111222/TOKEN9876",
    });
    assert.equal(discordMasked, "https://discord.com/api/webhooks/••••9876");

    const telegramMasked = maskChannelConfig("telegram", {
      botToken: "123456:ABCDEF-SECRET1234",
      chatId: "-10099887766",
    });
    assert.ok(telegramMasked.includes("bot••••1234"));
    assert.ok(!telegramMasked.includes("ABCDEF"));

    const emailMasked = maskChannelConfig("email", {
      to: "founder@acme.io",
    });
    assert.equal(emailMasked, "founder@••••.io");
    assert.ok(!emailMasked.includes("acme"));

    const webhookMasked = maskChannelConfig("webhook", {
      url: "https://api.acme.dev/hooks/mysecretWXYZ",
      secret: "whsec_abcdef",
    });
    assert.equal(
      webhookMasked,
      "https://api.acme.dev/hooks/••••WXYZ (HMAC signed)",
    );
    assert.ok(!webhookMasked.includes("whsec_abcdef"));
  });

  it("signs and verifies Stripe-style webhook HMAC signatures with replay protection", () => {
    const rawBody = JSON.stringify({ event: "monitor.failed", score: 40 });
    const secret = "whsec_super_secret";
    const nowSec = 1_750_000_000;

    const signed = signAlertWebhook(rawBody, secret, nowSec);
    assert.equal(signed.timestamp, String(nowSec));
    assert.ok(signed.signatureHeader.startsWith(`t=${nowSec},v1=`));

    const valid = verifyAlertWebhookSignature(
      rawBody,
      signed.headers["X-CheckoutGuard-Timestamp"],
      signed.headers["X-CheckoutGuard-Signature"],
      secret,
      300,
      nowSec + 60,
    );
    assert.equal(valid.valid, true);

    // Tampered body rejected
    const tampered = verifyAlertWebhookSignature(
      rawBody.replace("40", "99"),
      signed.headers["X-CheckoutGuard-Timestamp"],
      signed.headers["X-CheckoutGuard-Signature"],
      secret,
      300,
      nowSec + 60,
    );
    assert.equal(tampered.valid, false);

    // Wrong secret rejected
    const wrongSecret = verifyAlertWebhookSignature(
      rawBody,
      signed.headers["X-CheckoutGuard-Timestamp"],
      signed.headers["X-CheckoutGuard-Signature"],
      "wrong_secret",
      300,
      nowSec + 60,
    );
    assert.equal(wrongSecret.valid, false);

    // Expired timestamp rejected
    const expired = verifyAlertWebhookSignature(
      rawBody,
      signed.headers["X-CheckoutGuard-Timestamp"],
      signed.headers["X-CheckoutGuard-Signature"],
      secret,
      300,
      nowSec + 301,
    );
    assert.equal(expired.valid, false);
  });
});

describe("Postgres RLS Migration DDL Verification", () => {
  it("defines Phase 2 auth/alerts/flap tables and FORCE ROW LEVEL SECURITY policies", () => {
    const sqlPath = path.resolve(
      import.meta.dirname,
      "../db/migrations/0002_auth_alerts_flap.sql",
    );
    const sql = fs.readFileSync(sqlPath, "utf8");

    for (const token of [
      "CREATE TABLE IF NOT EXISTS users",
      "CREATE TABLE IF NOT EXISTS workspaces",
      "CREATE TABLE IF NOT EXISTS workspace_members",
      "CREATE TABLE IF NOT EXISTS auth_sessions",
      "CREATE TABLE IF NOT EXISTS auth_magic_links",
      "CREATE TABLE IF NOT EXISTS alert_channels",
      "FORCE ROW LEVEL SECURITY",
      "current_setting('app.workspace_id'",
      "flap_threshold",
      "cooldown_minutes",
      "incident_open",
      "channel_id",
      "event_type",
      "attempt_count",
    ]) {
      assert.ok(sql.includes(token), `Expected migration SQL to contain ${token}`);
    }
  });

  it("upgrades Phase 1 SQLite tables idempotently with Phase 2 columns and defaults", (t) => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-p2-mig-"));
    const dbPath = path.join(migDir, "legacy-p1.db");
    t.after(() => {
      fs.rmSync(migDir, { recursive: true, force: true });
    });

    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE monitors (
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
      CREATE TABLE audit_runs (
        id TEXT PRIMARY KEY,
        monitor_id TEXT REFERENCES monitors(id) ON DELETE CASCADE,
        target_url TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        job_status TEXT NOT NULL DEFAULT 'completed',
        status TEXT NOT NULL,
        score INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        checks_json TEXT NOT NULL,
        console_errors_json TEXT NOT NULL,
        network_failures_json TEXT NOT NULL,
        desktop_screenshot TEXT,
        mobile_screenshot TEXT,
        trace_artifact TEXT,
        error_message TEXT,
        share_slug TEXT NOT NULL UNIQUE,
        started_at TEXT,
        completed_at TEXT,
        request_options_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE alert_deliveries (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
        webhook_url TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO monitors VALUES (
        'mon-legacy', 'Legacy Monitor', 'https://example.com', NULL, NULL, NULL,
        15, NULL, 'pass', 100, NULL, '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO audit_runs VALUES (
        'run-legacy', 'mon-legacy', 'https://example.com', 'monitor', 'completed', 'pass',
        100, 1000, '[]', '[]', '[]', NULL, NULL, NULL, NULL, 'legacyp1', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO alert_deliveries VALUES (
        'del-legacy', 'run-legacy', 'https://hooks.example.com/1', 'sent', 200, '{}',
        '2026-01-01T00:00:00.000Z'
      );
    `);
    seed.close();

    const upgraded = createDatabase(dbPath);
    t.after(() => upgraded.close());

    const mon = getMonitorById(upgraded, "mon-legacy");
    assert.ok(mon);
    assert.equal(mon.workspaceId, null);
    assert.equal(mon.consecutiveFailures, 0);
    assert.equal(mon.flapThreshold, 2);
    assert.equal(mon.cooldownMinutes, 30);
    assert.equal(mon.incidentOpen, false);
    assert.equal(mon.paused, false);

    const run = getAuditRunById(upgraded, "run-legacy");
    assert.ok(run);
    assert.equal(run.workspaceId, null);
    assert.equal(run.isPublic, true);

    const del = getAlertDeliveryByRunId(upgraded, "run-legacy");
    assert.ok(del);
    assert.equal(del.channelId, null);
    assert.equal(del.eventType, "monitor.failed");
    assert.equal(del.attemptCount, 1);
  });
});

describe("Workspace Auth, Single-Use Magic Links, Cross-Tenant Isolation & CSRF", () => {
  let tempDir: string;
  let db: ReturnType<typeof createDatabase>;
  let browserPool: BrowserPool;
  let queue: AuditQueue;
  let server: ServerType;
  let baseUrl: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-auth-rls-"));
    const dbPath = path.join(tempDir, "auth.db");
    const artifactsDir = path.join(tempDir, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });

    db = createDatabase(dbPath);
    const storage = createLocalArtifactStorage(artifactsDir);
    browserPool = createBrowserPool({ maxConcurrent: 1 });
    queue = createAuditQueue({
      db,
      artifactsDir,
      storage,
      browserPool,
      allowLocalhost: true,
      autoProcess: false,
      retryDelaysMs: [5, 10],
    });

    const app = createApp({
      db,
      artifactsDir,
      allowLocalhost: true,
      queue,
      storage,
      browserPool,
      sessionSecret: "test-session-secret",
      masterKey: crypto.randomBytes(32).toString("hex"),
      retryDelaysMs: [5, 10],
    });

    await new Promise<void>((resolve) => {
      server = serve(
        { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
        (info: AddressInfo) => {
          baseUrl = `http://127.0.0.1:${info.port}`;
          resolve();
        },
      );
    });
  });

  after(async () => {
    await queue.stop();
    await browserPool.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("enforces single-use magic links, session resolution, and session revocation", () => {
    const link = requestMagicLink(db, {
      email: "owner@example.com",
      name: "Owner",
    });
    assert.ok(link.rawToken);

    // Token hash stored, not plaintext
    const storedRow = db
      .prepare("SELECT token_hash FROM auth_magic_links LIMIT 1")
      .get() as { token_hash: string };
    assert.notEqual(storedRow.token_hash, link.rawToken);

    const verified = verifyMagicLink(db, link.rawToken, "unit-secret");
    assert.equal(verified.user.email, "owner@example.com");
    assert.equal(verified.role, "owner");

    // Reusing consumed token must fail
    assert.throws(() => verifyMagicLink(db, link.rawToken, "unit-secret"));

    const cookieHeader = `checkoutguard_session=${encodeURIComponent(verified.sessionCookieValue)}`;
    const resolved = resolveSession(db, cookieHeader, "unit-secret");
    assert.ok(resolved);
    assert.equal(resolved.workspace.id, verified.workspace.id);

    // Tampered cookie rejected
    assert.equal(
      resolveSession(db, `checkoutguard_session=${verified.sessionId}.bad`, "unit-secret"),
      null,
    );

    // Revoke session invalidates cookie
    assert.equal(revokeSession(db, verified.sessionId), true);
    assert.equal(resolveSession(db, cookieHeader, "unit-secret"), null);
  });

  it("isolates monitors and encrypted alert channels across workspaces (404 cross-tenant) and blocks CSRF", async () => {
    // Unauthenticated monitor & auth/me requests return 401
    assert.equal((await fetch(`${baseUrl}/api/auth/me`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/monitors`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/alert-channels`)).status, 401);

    // Public endpoints stay open
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/demo/healthy-saas`)).status, 200);

    const alice = await authenticateUser(baseUrl, "alice@acme.io", "Alice");
    const bob = await authenticateUser(baseUrl, "bob@rival.io", "Bob");
    assert.notEqual(alice.me.workspace.id, bob.me.workspace.id);

    // Alice creates a monitor & a Slack alert channel
    const createMonRes = await fetch(`${baseUrl}/api/monitors`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: alice.cookie },
      body: JSON.stringify({
        name: "Alice Private Monitor",
        url: `${baseUrl}/demo/healthy-saas`,
        flapThreshold: 2,
        cooldownMinutes: 30,
      }),
    });
    assert.equal(createMonRes.status, 201);
    const aliceMonitor = (await createMonRes.json()) as Monitor;
    assert.equal(aliceMonitor.workspaceId, alice.me.workspace.id);

    const rawSlackSecret = "https://hooks.slack.com/services/T111/B222/SecretXYZ9";
    const createChRes = await fetch(`${baseUrl}/api/alert-channels`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: alice.cookie },
      body: JSON.stringify({
        kind: "slack",
        name: "Alice Slack",
        config: { webhookUrl: rawSlackSecret },
      }),
    });
    assert.equal(createChRes.status, 201);
    const aliceChannel = (await createChRes.json()) as AlertChannelPublicView & {
      configEncrypted?: string;
    };
    assert.equal(aliceChannel.configEncrypted, undefined);
    assert.equal(
      aliceChannel.configMasked,
      "https://hooks.slack.com/services/••••XYZ9",
    );

    // Listing channels never leaks plaintext webhook secret
    const aliceChListRes = await fetch(`${baseUrl}/api/alert-channels`, {
      headers: { cookie: alice.cookie },
    });
    assert.equal(aliceChListRes.status, 200);
    const aliceChListText = await aliceChListRes.text();
    assert.ok(!aliceChListText.includes("SecretXYZ9"));

    // Bob cannot list, patch, run, view runs, or delete Alice's monitor
    const bobListRes = await fetch(`${baseUrl}/api/monitors`, {
      headers: { cookie: bob.cookie },
    });
    const bobList = (await bobListRes.json()) as { monitors: Monitor[] };
    assert.equal(bobList.monitors.length, 0);

    assert.equal(
      (
        await fetch(`${baseUrl}/api/monitors/${aliceMonitor.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: bob.cookie },
          body: JSON.stringify({ name: "Hijacked" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/monitors/${aliceMonitor.id}/runs`, {
          headers: { cookie: bob.cookie },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/monitors/${aliceMonitor.id}/run`, {
          method: "POST",
          headers: { cookie: bob.cookie },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/monitors/${aliceMonitor.id}`, {
          method: "DELETE",
          headers: { cookie: bob.cookie },
        })
      ).status,
      404,
    );

    // Bob cannot test or delete Alice's alert channel
    assert.equal(
      (
        await fetch(`${baseUrl}/api/alert-channels/${aliceChannel.id}/test`, {
          method: "POST",
          headers: { cookie: bob.cookie },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/alert-channels/${aliceChannel.id}`, {
          method: "DELETE",
          headers: { cookie: bob.cookie },
        })
      ).status,
      404,
    );

    // CSRF Origin check rejects mismatched Origin on mutating requests
    const csrfBlocked = await fetch(`${baseUrl}/api/monitors`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: alice.cookie,
        origin: "https://evil.attacker.example",
      },
      body: JSON.stringify({
        name: "CSRF Attempt",
        url: `${baseUrl}/demo/healthy-saas`,
      }),
    });
    assert.equal(csrfBlocked.status, 403);

    // Logout revokes Alice's session
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: alice.cookie },
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: alice.cookie } }))
        .status,
      401,
    );
  });

  it("supports authMode: none for single-tenant local mode without cookies", async (t) => {
    const noAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-noauth-"));
    const noAuthDb = createDatabase(path.join(noAuthDir, "noauth.db"));
    const noAuthStorage = createLocalArtifactStorage(path.join(noAuthDir, "artifacts"));
    const noAuthPool = createBrowserPool({ maxConcurrent: 1 });
    const noAuthQueue = createAuditQueue({
      db: noAuthDb,
      artifactsDir: path.join(noAuthDir, "artifacts"),
      storage: noAuthStorage,
      browserPool: noAuthPool,
      allowLocalhost: true,
      autoProcess: false,
    });
    const noAuthApp = createApp({
      db: noAuthDb,
      artifactsDir: path.join(noAuthDir, "artifacts"),
      allowLocalhost: true,
      queue: noAuthQueue,
      storage: noAuthStorage,
      browserPool: noAuthPool,
      authMode: "none",
    });

    t.after(async () => {
      await noAuthQueue.stop();
      await noAuthPool.close();
      noAuthDb.close();
      fs.rmSync(noAuthDir, { recursive: true, force: true });
    });

    const meRes = await noAuthApp.request("/api/auth/me");
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()) as AuthMeResponse;
    assert.equal(me.authMode, "none");
    assert.equal(me.workspace.slug, "local-workspace");

    const monRes = await noAuthApp.request("/api/monitors");
    assert.equal(monRes.status, 200);
  });
});
