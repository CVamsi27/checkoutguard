import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { serve, type ServerType } from "@hono/node-server";
import type {
  AuditRun,
  Monitor,
  MonitorRunsResponse,
  RunMonitorResponse,
} from "../src/shared/types.ts";
import { dispatchChannelAlert } from "../src/server/alerts/dispatcher.ts";
import { createApp } from "../src/server/app.ts";
import type { FetchLike } from "../src/server/auditor.ts";
import { createBrowserPool, type BrowserPool } from "../src/server/browser-pool.ts";
import { verifyAlertWebhookSignature } from "../src/server/crypto.ts";
import { createDatabase } from "../src/server/db.ts";
import { createAuditQueue, type AuditQueue } from "../src/server/queue.ts";
import { createLocalArtifactStorage } from "../src/server/storage.ts";

function makeSampleRun(status: "pass" | "fail"): AuditRun {
  return {
    id: "run-123",
    workspaceId: "ws-1",
    monitorId: "mon-1",
    targetUrl: "https://acme.dev/pricing?token=[REDACTED]",
    triggerSource: "monitor",
    jobStatus: "completed",
    status,
    score: status === "pass" ? 100 : 35,
    durationMs: 1200,
    checks: [
      {
        id: "cta_mobile",
        label: "Mobile CTA & Occlusion (390x844)",
        status,
        weight: 15,
        score: status === "pass" ? 15 : 0,
        summary: status === "pass" ? "CTA visible" : "Blocked by promo modal",
      },
    ],
    consoleErrors: [],
    networkFailures: [],
    desktopScreenshot: null,
    mobileScreenshot: null,
    traceArtifact: null,
    errorMessage: null,
    shareSlug: "slug1234",
    isPublic: true,
    startedAt: "2026-12-02T00:00:00.000Z",
    completedAt: "2026-12-02T00:00:01.200Z",
    createdAt: "2026-12-02T00:00:01.200Z",
  };
}

const sampleMonitor: Pick<Monitor, "id" | "name" | "url" | "status" | "lastScore"> = {
  id: "mon-1",
  name: "Acme Pro Pricing",
  url: "https://acme.dev/pricing",
  status: "fail",
  lastScore: 35,
};

describe("Multi-Channel Alert Dispatcher & Retry Backoff", () => {
  it("formats Slack Block Kit, Discord Embeds (red/emerald), Telegram Markdown, Email, and HMAC Webhooks", async () => {
    const requests: Array<{
      url: string;
      headers: Headers;
      rawBody: string;
      body: Record<string, unknown>;
    }> = [];

    const fetcher: FetchLike = async (input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        rawBody,
        body: JSON.parse(rawBody) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // 1. Slack Block Kit
    const slackRes = await dispatchChannelAlert(
      {
        kind: "slack",
        config: { webhookUrl: "https://hooks.slack.com/services/T1/B2/SECRET" },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    assert.equal(slackRes.status, "sent");
    assert.ok(Array.isArray(requests[0].body.blocks));
    assert.ok(String(requests[0].body.text).includes("FAIL"));

    // 2. Discord Embed (red on fail, emerald on recovery)
    await dispatchChannelAlert(
      {
        kind: "discord",
        config: { webhookUrl: "https://discord.com/api/webhooks/11/22" },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    const failEmbeds = requests[1].body.embeds as Array<{ color: number }>;
    assert.equal(failEmbeds[0].color, 0xdc2626);

    await dispatchChannelAlert(
      {
        kind: "discord",
        config: { webhookUrl: "https://discord.com/api/webhooks/11/22" },
        eventType: "monitor.recovered",
        monitor: { ...sampleMonitor, status: "pass", lastScore: 100 },
        run: makeSampleRun("pass"),
      },
      { fetcher, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    const recEmbeds = requests[2].body.embeds as Array<{ color: number }>;
    assert.equal(recEmbeds[0].color, 0x059669);

    // 3. Telegram Bot API
    await dispatchChannelAlert(
      {
        kind: "telegram",
        config: { botToken: "123456:ABC-DEF", chatId: "-10042" },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    assert.equal(
      requests[3].url,
      "https://api.telegram.org/bot123456:ABC-DEF/sendMessage",
    );
    assert.equal(requests[3].body.chat_id, "-10042");
    assert.equal(requests[3].body.parse_mode, "Markdown");

    // 4. Email via Resend API when fetcher / RESEND_API_KEY is present
    await dispatchChannelAlert(
      {
        kind: "email",
        config: { to: "founder@acme.io" },
        eventType: "channel.test",
        monitor: sampleMonitor,
        channelName: "Founder Email",
      },
      {
        fetcher,
        allowLocalhost: true,
        retryDelaysMs: [5, 10],
        resendApiKey: "re_test_key",
      },
    );
    assert.equal(requests[4].url, "https://api.resend.com/emails");
    assert.equal(requests[4].body.to, "founder@acme.io");
    assert.equal(
      requests[4].headers.get("authorization"),
      "Bearer re_test_key",
    );

    // 5. Email local offline preview when neither RESEND_API_KEY nor fetcher is provided
    const prevResend = process.env.RESEND_API_KEY;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.RESEND_API_KEY;
      process.env.NODE_ENV = "test";
      const offlineEmail = await dispatchChannelAlert(
        {
          kind: "email",
          config: { to: "founder@acme.io" },
          eventType: "channel.test",
          monitor: sampleMonitor,
          channelName: "Offline Email",
        },
        { allowLocalhost: true },
      );
      assert.equal(offlineEmail.status, "sent");
      assert.equal(offlineEmail.httpStatus, 202);
      assert.equal(offlineEmail.attemptCount, 1);
      assert.equal(offlineEmail.payload.to, "founder@acme.io");
    } finally {
      if (prevResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevResend;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    // 6. Signed Webhook
    const secret = "whsec_flap_test";
    await dispatchChannelAlert(
      {
        kind: "webhook",
        config: { url: "https://hooks.acme.dev/cg", secret },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    const webhookReq = requests[5];
    const verified = verifyAlertWebhookSignature(
      webhookReq.rawBody,
      webhookReq.headers.get("x-checkoutguard-timestamp"),
      webhookReq.headers.get("x-checkoutguard-signature"),
      secret,
    );
    assert.equal(verified.valid, true);
  });

  it("retries transient 5xx/network errors up to 3 attempts with backoff and does not retry 4xx", async () => {
    let attempts = 0;
    const flakyFetcher: FetchLike = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("bad gateway", { status: 502 });
      }
      if (attempts === 2) {
        throw new Error("ECONNRESET");
      }
      return new Response("ok", { status: 200 });
    };

    const recoveredResult = await dispatchChannelAlert(
      {
        kind: "slack",
        config: { webhookUrl: "https://hooks.slack.com/services/T1/B2/XYZ" },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher: flakyFetcher, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    assert.equal(recoveredResult.status, "sent");
    assert.equal(recoveredResult.httpStatus, 200);
    assert.equal(recoveredResult.attemptCount, 3);
    assert.equal(attempts, 3);

    // Exhausted 500 stops at 3 attempts
    let failAttempts = 0;
    const always500: FetchLike = async () => {
      failAttempts += 1;
      return new Response("down", { status: 500 });
    };
    const exhausted = await dispatchChannelAlert(
      {
        kind: "discord",
        config: { webhookUrl: "https://discord.com/api/webhooks/1/2" },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher: always500, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.httpStatus, 500);
    assert.equal(exhausted.attemptCount, 3);
    assert.equal(failAttempts, 3);

    // Client 400 does NOT retry
    let clientErrAttempts = 0;
    const always400: FetchLike = async () => {
      clientErrAttempts += 1;
      return new Response("bad request", { status: 400 });
    };
    const noRetry = await dispatchChannelAlert(
      {
        kind: "slack",
        config: { webhookUrl: "https://hooks.slack.com/services/T1/B2/XYZ" },
        eventType: "monitor.failed",
        monitor: sampleMonitor,
        run: makeSampleRun("fail"),
      },
      { fetcher: always400, allowLocalhost: true, retryDelaysMs: [5, 10] },
    );
    assert.equal(noRetry.status, "failed");
    assert.equal(noRetry.httpStatus, 400);
    assert.equal(noRetry.attemptCount, 1);
    assert.equal(clientErrAttempts, 1);
  });
});

describe("2-Strike Flap Protection, Cooldown Window & Recovery Alerts (E2E)", () => {
  let tempDir: string;
  let db: ReturnType<typeof createDatabase>;
  let browserPool: BrowserPool;
  let queue: AuditQueue;
  let apiServer: ServerType;
  let apiBaseUrl: string;
  let targetServer: http.Server;
  let targetBaseUrl: string;
  let targetBroken = false;

  const capturedAlerts: Array<{
    url: string;
    headers: Headers;
    rawBody: string;
    body: Record<string, unknown>;
  }> = [];

  const mockedFetcher: FetchLike = async (input, init) => {
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    capturedAlerts.push({
      url: String(input),
      headers: new Headers(init?.headers),
      rawBody,
      body: JSON.parse(rawBody) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  before(async () => {
    targetServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/checkout")) {
        if (targetBroken) {
          res.writeHead(500, { "content-type": "text/html" });
          res.end("<html><body><h1>Checkout Error</h1></body></html>");
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>Hosted Checkout Ready</h1></body></html>");
        return;
      }

      if (targetBroken) {
        res.writeHead(500, { "content-type": "text/html" });
        res.end("<html><body><h1>Service Unavailable</h1></body></html>");
        return;
      }

      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
<html>
<head><title>Toggle Demo</title></head>
<body>
  <h1>Pro Plan $19/mo</h1>
  <a href="/checkout">Start Pro Checkout</a>
</body>
</html>`);
    });
    await new Promise<void>((resolve) =>
      targetServer.listen(0, "127.0.0.1", resolve),
    );
    const targetAddr = targetServer.address() as AddressInfo;
    targetBaseUrl = `http://127.0.0.1:${targetAddr.port}`;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-flap-test-"));
    const dbPath = path.join(tempDir, "flap.db");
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
      fetcher: mockedFetcher,
      retryDelaysMs: [5, 10],
    });
    queue.start();

    const app = createApp({
      db,
      artifactsDir,
      allowLocalhost: true,
      fetcher: mockedFetcher,
      queue,
      storage,
      browserPool,
      retryDelaysMs: [5, 10],
    });

    await new Promise<void>((resolve) => {
      apiServer = serve(
        { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
        (info: AddressInfo) => {
          apiBaseUrl = `http://127.0.0.1:${info.port}`;
          resolve();
        },
      );
    });
  });

  after(async () => {
    await queue.stop();
    await browserPool.close();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("suppresses single-strike flaps, opens incident on strike 2, suppresses inside cooldown, and sends recovery on pass", async () => {
    // Authenticate
    const linkRes = await fetch(`${apiBaseUrl}/api/auth/request-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ops@acme.io", name: "Ops" }),
    });
    const { devToken } = (await linkRes.json()) as { devToken: string };
    const verifyRes = await fetch(`${apiBaseUrl}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: devToken }),
    });
    const cookie = verifyRes.headers.get("set-cookie")!.split(";")[0];

    // Configure Slack + HMAC Webhook channels
    const webhookSecret = "whsec_e2e_flap";
    const slackUrl = "https://hooks.slack.com/services/T9/B9/SLK9";
    const hookUrl = "https://hooks.acme.test/incidents";

    assert.equal(
      (
        await fetch(`${apiBaseUrl}/api/alert-channels`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "slack",
            name: "Ops Slack",
            config: { webhookUrl: slackUrl },
          }),
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await fetch(`${apiBaseUrl}/api/alert-channels`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "webhook",
            name: "Ops Webhook",
            config: { url: hookUrl, secret: webhookSecret },
          }),
        })
      ).status,
      201,
    );

    // Create monitor with 2-strike flap protection and 60-minute cooldown
    const monRes = await fetch(`${apiBaseUrl}/api/monitors`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Toggle Pricing Monitor",
        url: `${targetBaseUrl}/pricing`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
        expectedCheckoutHost: "127.0.0.1",
        flapThreshold: 2,
        cooldownMinutes: 60,
      }),
    });
    assert.equal(monRes.status, 201);
    const monitor = (await monRes.json()) as Monitor;

    const triggerRun = async (): Promise<RunMonitorResponse> => {
      const res = await fetch(`${apiBaseUrl}/api/monitors/${monitor.id}/run`, {
        method: "POST",
        headers: { cookie },
      });
      assert.equal(res.status, 200);
      return (await res.json()) as RunMonitorResponse;
    };

    // 1. Single transient failure -> suppressed (0 alerts)
    targetBroken = true;
    const run1 = await triggerRun();
    assert.equal(run1.run.status, "fail");
    assert.equal(run1.monitor.consecutiveFailures, 1);
    assert.equal(run1.monitor.incidentOpen, false);
    assert.equal(capturedAlerts.length, 0);

    // 2. Immediate recovery -> resets consecutiveFailures to 0, still 0 alerts!
    targetBroken = false;
    const run2 = await triggerRun();
    assert.equal(run2.run.status, "pass");
    assert.equal(run2.monitor.consecutiveFailures, 0);
    assert.equal(run2.monitor.incidentOpen, false);
    assert.equal(capturedAlerts.length, 0);

    // 3. Strike 1 -> consecutiveFailures = 1, 0 alerts
    targetBroken = true;
    const run3 = await triggerRun();
    assert.equal(run3.run.status, "fail");
    assert.equal(run3.monitor.consecutiveFailures, 1);
    assert.equal(run3.monitor.incidentOpen, false);
    assert.equal(capturedAlerts.length, 0);

    // 4. Strike 2 -> confirms incident and fires monitor.failed to both channels!
    const run4 = await triggerRun();
    assert.equal(run4.run.status, "fail");
    assert.equal(run4.monitor.consecutiveFailures, 2);
    assert.equal(run4.monitor.incidentOpen, true);
    assert.ok(run4.monitor.lastAlertedAt);
    assert.equal(capturedAlerts.length, 2);

    const failSlack = capturedAlerts[0];
    const failHook = capturedAlerts[1];
    assert.equal(failSlack.url, slackUrl);
    assert.ok(Array.isArray(failSlack.body.blocks));
    assert.equal(failHook.url, hookUrl);
    assert.equal(failHook.body.event, "monitor.failed");
    assert.equal(
      verifyAlertWebhookSignature(
        failHook.rawBody,
        failHook.headers.get("x-checkoutguard-timestamp"),
        failHook.headers.get("x-checkoutguard-signature"),
        webhookSecret,
      ).valid,
      true,
    );

    // 5. Strike 3 inside 60m cooldown -> suppressed (still 2 alerts total)
    const run5 = await triggerRun();
    assert.equal(run5.run.status, "fail");
    assert.equal(run5.monitor.consecutiveFailures, 3);
    assert.equal(run5.monitor.incidentOpen, true);
    assert.equal(capturedAlerts.length, 2);

    // 6. Recovery -> resets incidentOpen & consecutiveFailures, fires monitor.recovered to both channels!
    targetBroken = false;
    const run6 = await triggerRun();
    assert.equal(run6.run.status, "pass");
    assert.equal(run6.monitor.consecutiveFailures, 0);
    assert.equal(run6.monitor.incidentOpen, false);
    assert.equal(capturedAlerts.length, 4);
    assert.ok(String(capturedAlerts[2].body.text).includes("RECOVERED"));
    assert.equal(capturedAlerts[3].body.event, "monitor.recovered");

    // Verify alert_deliveries recorded channelId & eventType
    const historyRes = await fetch(
      `${apiBaseUrl}/api/monitors/${monitor.id}/runs`,
      { headers: { cookie } },
    );
    const history = (await historyRes.json()) as MonitorRunsResponse;
    assert.equal(history.runs.length, 6);
    assert.equal(history.alertDeliveries.length, 4);
    assert.ok(
      history.alertDeliveries.some((d) => d.eventType === "monitor.failed"),
    );
    assert.ok(
      history.alertDeliveries.some((d) => d.eventType === "monitor.recovered"),
    );
    assert.ok(history.alertDeliveries.every((d) => d.channelId !== null));
  });
});
