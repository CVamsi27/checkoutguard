import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { serve, type ServerType } from "@hono/node-server";
import { chromium } from "playwright";
import type { AuditRun, EnqueueAuditResponse } from "../src/shared/types.ts";
import { createApp } from "../src/server/app.ts";
import { createBrowserPool, type BrowserPool } from "../src/server/browser-pool.ts";
import { createDatabase } from "../src/server/db.ts";
import {
  detectAntiBotChallenge,
  detectEmbeddedCheckout,
} from "../src/server/probes/embedded-checkout.ts";
import { createAuditQueue, type AuditQueue } from "../src/server/queue.ts";
import { createLocalArtifactStorage } from "../src/server/storage.ts";

describe("Embedded Checkout & Anti-Bot Probes (Playwright)", () => {
  let tempDir: string;
  let db: ReturnType<typeof createDatabase>;
  let browserPool: BrowserPool;
  let queue: AuditQueue;
  let server: ServerType;
  let baseUrl: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-embedded-test-"));
    const dbPath = path.join(tempDir, "embedded.db");
    const artifactsDir = path.join(tempDir, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });

    db = createDatabase(dbPath);
    const storage = createLocalArtifactStorage(artifactsDir);
    browserPool = createBrowserPool({ maxConcurrent: 2 });
    queue = createAuditQueue({
      db,
      artifactsDir,
      storage,
      browserPool,
      allowLocalhost: true,
    });
    queue.start();

    const app = createApp({
      db,
      artifactsDir,
      allowLocalhost: true,
      queue,
      storage,
      browserPool,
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

  async function runAuditViaApi(targetPath: string, ctaText?: string, expectedPrice?: string): Promise<AuditRun> {
    const enqueueRes = await fetch(`${baseUrl}/api/audits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${baseUrl}${targetPath}`,
        ctaText,
        expectedPrice,
      }),
    });
    assert.equal(enqueueRes.status, 202);
    const enqueued = (await enqueueRes.json()) as EnqueueAuditResponse;
    const result = await queue.waitForRun(enqueued.id);
    return result.run;
  }

  it("scores 100/100 pass for /demo/embedded-stripe (stripe_embedded)", async () => {
    const run = await runAuditViaApi(
      "/demo/embedded-stripe",
      "Start Pro Checkout",
      "$19/mo",
    );

    assert.equal(run.status, "pass");
    assert.equal(run.score, 100);
    assert.equal(run.consoleErrors.length, 0);
    assert.equal(run.networkFailures.length, 0);

    const handshake = run.checks.find((c) => c.id === "checkout_handshake");
    assert.ok(handshake);
    assert.equal(handshake.status, "pass");
    assert.equal(handshake.score, 20);
    assert.ok(
      handshake.summary.includes("stripe_embedded"),
      `Expected stripe_embedded in summary, got: ${handshake.summary}`,
    );
  });

  it("scores 100/100 pass for /demo/embedded-lemonsqueezy (lemonsqueezy_overlay)", async () => {
    const run = await runAuditViaApi(
      "/demo/embedded-lemonsqueezy",
      "Start Pro Checkout",
      "$19/mo",
    );

    assert.equal(run.status, "pass");
    assert.equal(run.score, 100);
    const handshake = run.checks.find((c) => c.id === "checkout_handshake");
    assert.ok(handshake);
    assert.equal(handshake.status, "pass");
    assert.equal(handshake.score, 20);
    assert.ok(
      handshake.summary.includes("lemonsqueezy_overlay"),
      `Expected lemonsqueezy_overlay in summary, got: ${handshake.summary}`,
    );
  });

  it("scores 100/100 pass for /demo/embedded-razorpay (razorpay_modal)", async () => {
    const run = await runAuditViaApi(
      "/demo/embedded-razorpay",
      "Start Pro Checkout",
      "$19/mo",
    );

    assert.equal(run.status, "pass");
    assert.equal(run.score, 100);
    const handshake = run.checks.find((c) => c.id === "checkout_handshake");
    assert.ok(handshake);
    assert.equal(handshake.status, "pass");
    assert.equal(handshake.score, 20);
    assert.ok(
      handshake.summary.includes("razorpay_modal"),
      `Expected razorpay_modal in summary, got: ${handshake.summary}`,
    );
  });

  it("surfaces warn diagnostics when /demo/antibot-saas blocks page with .cf-turnstile", async () => {
    const run = await runAuditViaApi("/demo/antibot-saas");

    assert.equal(run.status, "warn");
    const ctaDesktop = run.checks.find((c) => c.id === "cta_desktop");
    assert.ok(ctaDesktop);
    assert.equal(ctaDesktop.status, "warn");
    assert.ok(ctaDesktop.summary.toLowerCase().includes("anti-bot"));
    assert.ok(ctaDesktop.summary.toLowerCase().includes("turnstile"));
  });

  it("detects iframe-based embedded overlays and ignores hidden overlays in DOM probe", async (t) => {
    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close().catch(() => {});
    });
    const context = await browser.newContext();
    t.after(async () => {
      await context.close().catch(() => {});
    });
    const page = await context.newPage();

    await page.setContent(`
      <div style="display:none">
        <iframe src="https://checkout.stripe.com/c/pay/cs_hidden" width="400" height="300"></iframe>
      </div>
      <div class="g-recaptcha" data-sitekey="abc" style="width:300px;height:75px;"></div>
    `);

    const hiddenCheck = await detectEmbeddedCheckout(page);
    assert.equal(hiddenCheck.detected, false);

    const recaptchaCheck = await detectAntiBotChallenge(page);
    assert.equal(recaptchaCheck.detected, true);
    assert.equal(recaptchaCheck.provider, "recaptcha");
    assert.equal(recaptchaCheck.selector, ".g-recaptcha");

    await page.setContent(`
      <iframe src="about:blank" data-stripe-embedded="true" style="width:400px;height:300px;display:block;"></iframe>
    `);
    const visibleStripe = await detectEmbeddedCheckout(page);
    assert.equal(visibleStripe.detected, true);
    assert.equal(visibleStripe.provider, "stripe_embedded");
  });
});
