import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { serve, type ServerType } from "@hono/node-server";
import type {
  AuditRun,
  AuditStreamEvent,
  EnqueueAuditResponse,
  Monitor,
  MonitorRunsResponse,
  RunMonitorResponse,
} from "../src/shared/types.ts";
import { createApp } from "../src/server/app.ts";
import type { FetchLike } from "../src/server/auditor.ts";
import { createBrowserPool, type BrowserPool } from "../src/server/browser-pool.ts";
import { verifyAlertWebhookSignature } from "../src/server/crypto.ts";
import { createDatabase } from "../src/server/db.ts";
import { createAuditQueue, type AuditQueue } from "../src/server/queue.ts";
import { createLocalArtifactStorage } from "../src/server/storage.ts";

interface CapturedWebhookCall {
  url: string;
  headers: Headers;
  rawBody: string;
  body: Record<string, unknown>;
}

async function signInTestWorkspace(
  baseUrl: string,
  email: string,
  name: string,
): Promise<string> {
  const linkRes = await fetch(`${baseUrl}/api/auth/request-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name }),
  });
  assert.equal(linkRes.status, 200);
  const linkData = (await linkRes.json()) as { devToken?: string };
  assert.ok(linkData.devToken, "Expected devToken in local/test mode");

  const verifyRes = await fetch(`${baseUrl}/api/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: linkData.devToken }),
  });
  assert.equal(verifyRes.status, 200);
  const setCookie = verifyRes.headers.get("set-cookie");
  assert.ok(setCookie, "Expected Set-Cookie header on auth verify");
  return setCookie.split(";")[0];
}

async function collectSseEvents(streamUrl: string): Promise<AuditStreamEvent[]> {
  const res = await fetch(streamUrl);
  assert.equal(res.status, 200);
  const contentType = res.headers.get("content-type") ?? "";
  assert.ok(
    contentType.includes("text/event-stream"),
    `Expected text/event-stream, got ${contentType}`,
  );
  assert.ok(res.body, "Expected SSE response body stream");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: AuditStreamEvent[] = [];
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sepIndex = buffer.indexOf("\n\n");
    while (sepIndex !== -1) {
      const frame = buffer.slice(0, sepIndex);
      buffer = buffer.slice(sepIndex + 2);
      for (const line of frame.split("\n")) {
        if (line.startsWith("data: ")) {
          const parsed = JSON.parse(line.slice(6)) as AuditStreamEvent;
          events.push(parsed);
        }
      }
      sepIndex = buffer.indexOf("\n\n");
    }
  }

  return events;
}

describe("CheckoutGuard API & Playwright E2E (Phase 1)", () => {
  let tempDir: string;
  let dbPath: string;
  let artifactsDir: string;
  let server: ServerType;
  let baseUrl: string;
  let db: ReturnType<typeof createDatabase>;
  let browserPool: BrowserPool;
  let queue: AuditQueue;
  const webhookCalls: CapturedWebhookCall[] = [];

  const mockedFetcher: FetchLike = async (input, init) => {
    const bodyText = typeof init?.body === "string" ? init.body : "{}";
    webhookCalls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      rawBody: bodyText,
      body: JSON.parse(bodyText) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkoutguard-test-"));
    dbPath = path.join(tempDir, "test.db");
    artifactsDir = path.join(tempDir, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });

    db = createDatabase(dbPath);
    const storage = createLocalArtifactStorage(artifactsDir);
    browserPool = createBrowserPool({ maxConcurrent: 2, maxUsesPerBrowser: 100 });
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
      server = serve(
        {
          fetch: app.fetch,
          port: 0,
          hostname: "127.0.0.1",
        },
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
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("responds healthy on GET /api/health", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; service: string };
    assert.equal(body.ok, true);
    assert.equal(body.service, "checkoutguard");
  });

  it("enqueues /demo/healthy-saas (202), streams SSE progress, passes with score >= 90, and serves PNG artifacts", async () => {
    const enqueueRes = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${baseUrl}/demo/healthy-saas`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
      }),
    });

    assert.equal(enqueueRes.status, 202);
    const enqueued = (await enqueueRes.json()) as EnqueueAuditResponse;
    assert.equal(enqueued.jobStatus, "queued");
    assert.ok(enqueued.id);
    assert.ok(enqueued.shareSlug);
    assert.equal(enqueued.streamUrl, `/api/audits/${enqueued.id}/stream`);

    const events = await collectSseEvents(`${baseUrl}${enqueued.streamUrl}`);
    assert.ok(events.length >= 2, `Expected SSE events, got ${events.length}`);
    const lastEvent = events[events.length - 1];
    assert.equal(lastEvent.step, "completed");
    assert.equal(lastEvent.jobStatus, "completed");
    assert.equal(lastEvent.status, "pass");

    const runRes = await fetch(`${baseUrl}/api/audits/${enqueued.id}`);
    assert.equal(runRes.status, 200);
    const run = (await runRes.json()) as AuditRun;

    assert.equal(run.jobStatus, "completed");
    assert.equal(run.status, "pass");
    assert.ok(run.score >= 90, `Expected score >= 90, got ${run.score}`);
    assert.equal(run.consoleErrors.length, 0);
    assert.equal(run.networkFailures.length, 0);
    assert.equal(run.traceArtifact, null);

    for (const check of run.checks) {
      assert.equal(
        check.status,
        "pass",
        `Expected check ${check.id} to pass, got ${check.status}: ${check.summary}`,
      );
    }

    assert.ok(run.desktopScreenshot);
    assert.ok(run.mobileScreenshot);
    assert.ok(fs.existsSync(path.join(artifactsDir, run.desktopScreenshot)));
    assert.ok(fs.existsSync(path.join(artifactsDir, run.mobileScreenshot)));

    const pngRes = await fetch(`${baseUrl}/api/artifacts/${run.desktopScreenshot}`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get("content-type"), "image/png");
    assert.equal(pngRes.headers.get("x-content-type-options"), "nosniff");
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    assert.deepEqual(Array.from(pngBytes.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    const reportRes = await fetch(`${baseUrl}/api/reports/${run.shareSlug}`);
    assert.equal(reportRes.status, 200);
    const report = (await reportRes.json()) as AuditRun;
    assert.equal(report.id, run.id);
    assert.equal(report.shareSlug, run.shareSlug);

    // Connecting to SSE after completion immediately emits terminal event and closes
    const replayEvents = await collectSseEvents(`${baseUrl}${enqueued.streamUrl}`);
    assert.equal(replayEvents.length, 1);
    assert.equal(replayEvents[0].step, "completed");
  });

  it("audits /demo/broken-saas via 202 + SSE as fail and saves downloadable .zip trace artifact", async () => {
    const enqueueRes = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${baseUrl}/demo/broken-saas`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
      }),
    });

    assert.equal(enqueueRes.status, 202);
    const enqueued = (await enqueueRes.json()) as EnqueueAuditResponse;

    const events = await collectSseEvents(`${baseUrl}${enqueued.streamUrl}`);
    const lastEvent = events[events.length - 1];
    assert.equal(lastEvent.step, "completed");
    assert.equal(lastEvent.status, "fail");

    const runRes = await fetch(`${baseUrl}/api/audits/${enqueued.id}`);
    assert.equal(runRes.status, 200);
    const run = (await runRes.json()) as AuditRun;

    assert.equal(run.jobStatus, "completed");
    assert.equal(run.status, "fail");
    assert.ok(run.score < 70, `Expected broken score < 70, got ${run.score}`);

    assert.ok(
      run.consoleErrors.some((e) =>
        e.message.includes("Stripe.js failed to initialize"),
      ),
      `Expected Stripe.js console error, got ${JSON.stringify(run.consoleErrors)}`,
    );

    assert.ok(
      run.networkFailures.some(
        (n) => n.url.includes("/demo/api/pricing-config") && n.status === 500,
      ),
      `Expected 500 pricing-config failure, got ${JSON.stringify(run.networkFailures)}`,
    );

    const mobileCheck = run.checks.find((c) => c.id === "cta_mobile");
    assert.ok(mobileCheck);
    assert.equal(mobileCheck.status, "fail");
    assert.ok(
      mobileCheck.summary.includes("mobile-promo-overlay"),
      `Expected mobile occlusion summary to name overlay, got: ${mobileCheck.summary}`,
    );

    const handshakeCheck = run.checks.find((c) => c.id === "checkout_handshake");
    assert.ok(handshakeCheck);
    assert.equal(handshakeCheck.status, "fail");
    assert.ok(
      handshakeCheck.summary.includes("500"),
      `Expected checkout handshake to report HTTP 500, got: ${handshakeCheck.summary}`,
    );

    assert.equal(run.traceArtifact, `trace-${run.id}.zip`);
    const traceRes = await fetch(`${baseUrl}/api/artifacts/${run.traceArtifact}`);
    assert.equal(traceRes.status, 200);
    assert.equal(traceRes.headers.get("content-type"), "application/zip");
    assert.equal(traceRes.headers.get("x-content-type-options"), "nosniff");
    const zipBytes = new Uint8Array(await traceRes.arrayBuffer());
    assert.deepEqual(Array.from(zipBytes.slice(0, 2)), [0x50, 0x4b]);
  });

  it("rejects invalid audit URLs, missing runs/slugs, and artifact traversal attempts", async () => {
    const badAudit = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "javascript:alert(1)" }),
    });
    assert.equal(badAudit.status, 400);

    const missingRun = await fetch(`${baseUrl}/api/audits/nonexistent-id`);
    assert.equal(missingRun.status, 404);

    const missingStream = await fetch(`${baseUrl}/api/audits/nonexistent-id/stream`);
    assert.equal(missingStream.status, 404);

    const missingReport = await fetch(`${baseUrl}/api/reports/nonexistent-slug`);
    assert.equal(missingReport.status, 404);

    const badArtifact = await fetch(
      `${baseUrl}/api/artifacts/..%2F..%2Fpackage.json`,
    );
    assert.equal(badArtifact.status, 400);
  });

  it("enforces per-IP sliding-window rate limits with HTTP 429 on POST /api/audits", async (t) => {
    const rlDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkoutguard-rl-"));
    const rlDb = createDatabase(path.join(rlDir, "rl.db"));
    const rlStorage = createLocalArtifactStorage(path.join(rlDir, "artifacts"));
    const rlPool = createBrowserPool({ maxConcurrent: 1 });
    const rlQueue = createAuditQueue({
      db: rlDb,
      artifactsDir: path.join(rlDir, "artifacts"),
      storage: rlStorage,
      browserPool: rlPool,
      allowLocalhost: true,
      autoProcess: false,
    });
    const rlApp = createApp({
      db: rlDb,
      artifactsDir: path.join(rlDir, "artifacts"),
      allowLocalhost: true,
      queue: rlQueue,
      storage: rlStorage,
      browserPool: rlPool,
      rateLimitPerIp: 2,
      rateLimitWindowMs: 60_000,
    });

    let rlBaseUrl = "";
    const rlServer = await new Promise<ServerType>((resolve) => {
      const s = serve(
        { fetch: rlApp.fetch, port: 0, hostname: "127.0.0.1" },
        (info: AddressInfo) => {
          rlBaseUrl = `http://127.0.0.1:${info.port}`;
          resolve(s);
        },
      );
    });

    t.after(async () => {
      await rlQueue.stop();
      await rlPool.close();
      await new Promise<void>((resolve) => rlServer.close(() => resolve()));
      rlDb.close();
      fs.rmSync(rlDir, { recursive: true, force: true });
    });

    const postAudit = () =>
      fetch(`${rlBaseUrl}/api/audits`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.42",
        },
        body: JSON.stringify({ url: `${rlBaseUrl}/demo/healthy-saas` }),
      });

    const res1 = await postAudit();
    assert.equal(res1.status, 202);
    const res2 = await postAudit();
    assert.equal(res2.status, 202);
    const res3 = await postAudit();
    assert.equal(res3.status, 429);
    assert.ok(res3.headers.get("retry-after"));
  });

  it("requires workspace auth for monitors/channels, supports PATCH + 2-strike alerts, keeps reports/badges public, and cascades delete", async () => {
    const unauthList = await fetch(`${baseUrl}/api/monitors`);
    assert.equal(unauthList.status, 401);

    const cookie = await signInTestWorkspace(
      baseUrl,
      "founder@checkoutguard.test",
      "Test Founder",
    );

    const channelSecret = "whsec_api_test_secret";
    const chUrl = "https://hooks.example.test/workspace-channel";
    const createChRes = await fetch(`${baseUrl}/api/alert-channels`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify({
        kind: "webhook",
        name: "Primary Webhook",
        config: { url: chUrl, secret: channelSecret },
      }),
    });
    assert.equal(createChRes.status, 201);
    const createdChannel = (await createChRes.json()) as { id: string; configMasked: string };
    assert.ok(createdChannel.configMasked.includes("••••"));

    const testChRes = await fetch(
      `${baseUrl}/api/alert-channels/${createdChannel.id}/test`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    assert.equal(testChRes.status, 200);
    const testChBody = (await testChRes.json()) as { ok: boolean };
    assert.equal(testChBody.ok, true);

    const webhookUrl = "https://hooks.example.test/checkoutguard-alerts";
    const createRes = await fetch(`${baseUrl}/api/monitors`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Broken Demo <Monitor>",
        url: `${baseUrl}/demo/broken-saas`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
        intervalMinutes: 10,
        flapThreshold: 2,
        cooldownMinutes: 30,
        webhookUrl,
      }),
    });

    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as Monitor;
    assert.equal(created.status, "pending");
    assert.equal(created.flapThreshold, 2);
    assert.equal(created.paused, false);

    const patchRes = await fetch(`${baseUrl}/api/monitors/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as Monitor;
    assert.equal(patched.paused, true);

    const resumeRes = await fetch(`${baseUrl}/api/monitors/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeRes.status, 200);

    const listRes = await fetch(`${baseUrl}/api/monitors`, {
      headers: { cookie },
    });
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { monitors: Monitor[] };
    assert.ok(listData.monitors.some((m) => m.id === created.id));

    // SVG badges remain public without session cookie
    const pendingBadgeRes = await fetch(`${baseUrl}/api/badge/${created.id}.svg`);
    assert.equal(pendingBadgeRes.status, 200);
    assert.equal(
      pendingBadgeRes.headers.get("content-type"),
      "image/svg+xml; charset=utf-8",
    );
    assert.equal(
      pendingBadgeRes.headers.get("cache-control"),
      "no-cache, max-age=0",
    );
    const pendingSvg = await pendingBadgeRes.text();
    assert.ok(pendingSvg.includes("Broken Demo &lt;Monitor&gt;"));
    assert.ok(pendingSvg.includes(">pending<"));

    // Strike 1: fails, updates status, suppresses alert (2-strike flap protection)
    const callsBeforeStrike1 = webhookCalls.length;
    const strike1Res = await fetch(`${baseUrl}/api/monitors/${created.id}/run`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(strike1Res.status, 200);
    const strike1Payload = (await strike1Res.json()) as RunMonitorResponse;
    assert.equal(strike1Payload.monitor.status, "fail");
    assert.equal(strike1Payload.monitor.consecutiveFailures, 1);
    assert.equal(strike1Payload.monitor.incidentOpen, false);
    assert.equal(strike1Payload.alertDelivery, null);
    assert.equal(webhookCalls.length, callsBeforeStrike1);

    // Strike 2: confirms incident and dispatches signed workspace channel + legacy webhook
    const callsBeforeStrike2 = webhookCalls.length;
    const runRes = await fetch(`${baseUrl}/api/monitors/${created.id}/run`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(runRes.status, 200);
    const runPayload = (await runRes.json()) as RunMonitorResponse;

    assert.equal(runPayload.monitor.status, "fail");
    assert.equal(runPayload.monitor.consecutiveFailures, 2);
    assert.equal(runPayload.monitor.incidentOpen, true);
    assert.equal(runPayload.run.status, "fail");
    assert.equal(runPayload.run.jobStatus, "completed");
    assert.ok(runPayload.run.traceArtifact?.endsWith(".zip"));
    assert.ok(runPayload.alertDelivery);
    assert.equal(runPayload.alertDelivery.status, "sent");
    assert.equal(runPayload.alertDelivery.httpStatus, 200);
    assert.equal(runPayload.alertDelivery.eventType, "monitor.failed");

    assert.equal(webhookCalls.length, callsBeforeStrike2 + 2);
    const channelCall = webhookCalls[callsBeforeStrike2];
    const legacyCall = webhookCalls[callsBeforeStrike2 + 1];
    assert.equal(channelCall.url, chUrl);
    assert.equal(channelCall.body.event, "monitor.failed");
    const sigCheck = verifyAlertWebhookSignature(
      channelCall.rawBody,
      channelCall.headers.get("x-checkoutguard-timestamp"),
      channelCall.headers.get("x-checkoutguard-signature"),
      channelSecret,
    );
    assert.equal(sigCheck.valid, true);
    assert.equal(legacyCall.url, webhookUrl);
    assert.equal(legacyCall.body.event, "monitor.failed");

    // Shareable report remains public without cookie
    const publicReportRes = await fetch(
      `${baseUrl}/api/reports/${runPayload.run.shareSlug}`,
    );
    assert.equal(publicReportRes.status, 200);

    const historyRes = await fetch(`${baseUrl}/api/monitors/${created.id}/runs`, {
      headers: { cookie },
    });
    assert.equal(historyRes.status, 200);
    const history = (await historyRes.json()) as MonitorRunsResponse;
    assert.equal(history.runs.length, 2);
    assert.equal(history.alertDeliveries.length, 2);

    const failedBadgeRes = await fetch(`${baseUrl}/api/badge/${created.id}.svg`);
    assert.equal(failedBadgeRes.status, 200);
    const failedSvg = await failedBadgeRes.text();
    assert.ok(failedSvg.includes("#dc2626"));
    assert.ok(failedSvg.includes(`broken ${runPayload.run.score}/100`));

    const delRes = await fetch(`${baseUrl}/api/monitors/${created.id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(delRes.status, 200);

    const afterDeleteRes = await fetch(`${baseUrl}/api/monitors/${created.id}/runs`, {
      headers: { cookie },
    });
    assert.equal(afterDeleteRes.status, 404);
  });
});
