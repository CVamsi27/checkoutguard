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
import { createDatabase } from "../src/server/db.ts";
import { createAuditQueue, type AuditQueue } from "../src/server/queue.ts";
import { createLocalArtifactStorage } from "../src/server/storage.ts";

interface CapturedWebhookCall {
  url: string;
  body: Record<string, unknown>;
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

  it("supports monitor CRUD, manual run with webhook alert delivery, SVG badge, and cascade delete", async () => {
    const webhookUrl = "https://hooks.example.test/checkoutguard-alerts";
    const createRes = await fetch(`${baseUrl}/api/monitors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Broken Demo <Monitor>",
        url: `${baseUrl}/demo/broken-saas`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
        intervalMinutes: 10,
        webhookUrl,
      }),
    });

    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as Monitor;
    assert.equal(created.status, "pending");

    const listRes = await fetch(`${baseUrl}/api/monitors`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { monitors: Monitor[] };
    assert.ok(listData.monitors.some((m) => m.id === created.id));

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

    const callsBefore = webhookCalls.length;
    const runRes = await fetch(`${baseUrl}/api/monitors/${created.id}/run`, {
      method: "POST",
    });
    assert.equal(runRes.status, 200);
    const runPayload = (await runRes.json()) as RunMonitorResponse;

    assert.equal(runPayload.monitor.status, "fail");
    assert.equal(runPayload.run.status, "fail");
    assert.equal(runPayload.run.jobStatus, "completed");
    assert.ok(runPayload.run.traceArtifact?.endsWith(".zip"));
    assert.ok(runPayload.alertDelivery);
    assert.equal(runPayload.alertDelivery.status, "sent");
    assert.equal(runPayload.alertDelivery.httpStatus, 200);

    assert.equal(webhookCalls.length, callsBefore + 1);
    assert.equal(webhookCalls[callsBefore].url, webhookUrl);
    assert.equal(
      webhookCalls[callsBefore].body.event,
      "checkoutguard.audit.failed",
    );

    const historyRes = await fetch(`${baseUrl}/api/monitors/${created.id}/runs`);
    assert.equal(historyRes.status, 200);
    const history = (await historyRes.json()) as MonitorRunsResponse;
    assert.equal(history.runs.length, 1);
    assert.equal(history.alertDeliveries.length, 1);

    const failedBadgeRes = await fetch(`${baseUrl}/api/badge/${created.id}.svg`);
    assert.equal(failedBadgeRes.status, 200);
    const failedSvg = await failedBadgeRes.text();
    assert.ok(failedSvg.includes("#dc2626"));
    assert.ok(failedSvg.includes(`broken ${runPayload.run.score}/100`));

    const delRes = await fetch(`${baseUrl}/api/monitors/${created.id}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);

    const afterDeleteRes = await fetch(`${baseUrl}/api/monitors/${created.id}/runs`);
    assert.equal(afterDeleteRes.status, 404);
  });
});
