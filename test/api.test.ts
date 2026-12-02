import assert from "node:assert/strict";
import fs from "node:fs";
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
import { createApp } from "../src/server/app.ts";
import type { FetchLike } from "../src/server/auditor.ts";
import { createDatabase } from "../src/server/db.ts";

interface CapturedWebhookCall {
  url: string;
  body: Record<string, unknown>;
}

describe("CheckoutGuard API & Playwright E2E", () => {
  let tempDir: string;
  let dbPath: string;
  let artifactsDir: string;
  let server: ServerType;
  let baseUrl: string;
  let db: ReturnType<typeof createDatabase>;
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
    const app = createApp({
      db,
      artifactsDir,
      allowLocalhost: true,
      fetcher: mockedFetcher,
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

  it("audits /demo/healthy-saas as pass with score >= 90 and serves PNG artifacts", async () => {
    const res = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${baseUrl}/demo/healthy-saas`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
      }),
    });

    assert.equal(res.status, 201);
    const run = (await res.json()) as AuditRun;

    assert.equal(run.status, "pass");
    assert.ok(run.score >= 90, `Expected score >= 90, got ${run.score}`);
    assert.equal(run.consoleErrors.length, 0);
    assert.equal(run.networkFailures.length, 0);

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
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    assert.deepEqual(Array.from(pngBytes.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    const reportRes = await fetch(`${baseUrl}/api/reports/${run.shareSlug}`);
    assert.equal(reportRes.status, 200);
    const report = (await reportRes.json()) as AuditRun;
    assert.equal(report.id, run.id);
    assert.equal(report.shareSlug, run.shareSlug);
  });

  it("audits /demo/broken-saas as fail and catches console, 500 fetch, mobile occlusion, and broken checkout", async () => {
    const res = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${baseUrl}/demo/broken-saas`,
        ctaText: "Start Pro Checkout",
        expectedPrice: "$19/mo",
      }),
    });

    assert.equal(res.status, 201);
    const run = (await res.json()) as AuditRun;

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
  });

  it("rejects invalid audit URLs, missing slugs, and artifact traversal attempts", async () => {
    const badAudit = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "javascript:alert(1)" }),
    });
    assert.equal(badAudit.status, 400);

    const missingReport = await fetch(`${baseUrl}/api/reports/nonexistent-slug`);
    assert.equal(missingReport.status, 404);

    const badArtifact = await fetch(
      `${baseUrl}/api/artifacts/..%2F..%2Fpackage.json`,
    );
    assert.equal(badArtifact.status, 400);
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
