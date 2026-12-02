import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { Browser } from "playwright";
import { createBrowserPool } from "../src/server/browser-pool.ts";
import {
  claimNextQueuedAuditRun,
  createDatabase,
  createQueuedAuditRun,
  getAuditRunById,
  reapStaleAuditRuns,
} from "../src/server/db.ts";
import { SlidingWindowRateLimiter } from "../src/server/queue.ts";
import {
  ArtifactValidationError,
  createLocalArtifactStorage,
} from "../src/server/storage.ts";

describe("BrowserPool", () => {
  it("enforces bounded concurrency and recycles browsers after maxUsesPerBrowser", async (t) => {
    let launchCount = 0;
    let closedCount = 0;

    const pool = createBrowserPool({
      maxConcurrent: 2,
      maxUsesPerBrowser: 2,
      launchBrowser: async () => {
        launchCount += 1;
        let connected = true;
        return {
          isConnected: () => connected,
          close: async () => {
            if (connected) {
              connected = false;
              closedCount += 1;
            }
          },
        } as unknown as Browser;
      },
    });
    t.after(async () => {
      await pool.close();
    });

    let maxObservedActive = 0;
    let currentActive = 0;
    const seenBrowsers = new Set<Browser>();

    await Promise.all(
      Array.from({ length: 5 }, async (_, i) => {
        await pool.runWithBrowser(async (browser) => {
          seenBrowsers.add(browser);
          currentActive += 1;
          maxObservedActive = Math.max(maxObservedActive, currentActive);
          await new Promise((r) => setTimeout(r, 25 + i * 5));
          currentActive -= 1;
        });
      }),
    );

    assert.ok(maxObservedActive <= 2, `Expected <=2 concurrent slots, got ${maxObservedActive}`);
    assert.equal(pool.activeSlots(), 0);
    assert.equal(pool.queuedCount(), 0);
    // 5 uses with maxUsesPerBrowser=2 requires 3 launches (uses 1-2, 3-4, 5)
    assert.equal(launchCount, 3);
    assert.equal(seenBrowsers.size, 3);
    // First 2 browsers retired and closed once active refs drained
    assert.equal(closedCount, 2);

    await pool.close();
    assert.equal(closedCount, 3);
  });
});

describe("LocalArtifactStorage", () => {
  it("stores, reads, checks, deletes .png and .zip artifacts and blocks traversal", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-storage-test-"));
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const storage = createLocalArtifactStorage(dir);
    assert.equal(storage.getContentType("shot-1.png"), "image/png");
    assert.equal(storage.getContentType("trace-1.zip"), "application/zip");

    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    await storage.putArtifact("shot-1.png", pngBytes);
    assert.equal(await storage.hasArtifact("shot-1.png"), true);
    const loaded = await storage.getArtifact("shot-1.png");
    assert.deepEqual(Array.from(loaded ?? []), [0x89, 0x50, 0x4e, 0x47]);

    assert.equal(await storage.deleteArtifact("shot-1.png"), true);
    assert.equal(await storage.hasArtifact("shot-1.png"), false);
    assert.equal(await storage.getArtifact("shot-1.png"), null);

    for (const badName of [
      "../secret.png",
      "sub/shot.png",
      "bad.exe",
      "trace..zip",
      "report.html",
    ]) {
      await assert.rejects(
        () => storage.getArtifact(badName),
        ArtifactValidationError,
      );
      assert.throws(
        () => storage.getContentType(badName),
        ArtifactValidationError,
      );
    }
  });
});

describe("SQLite Phase 1 schema migration and stale reaper", () => {
  it("migrates legacy v0.1 audit_runs tables idempotently and reaps stale running jobs", () => {
    const legacyDb = new DatabaseSync(":memory:");
    legacyDb.exec(`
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
        status TEXT NOT NULL,
        score INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        checks_json TEXT NOT NULL,
        console_errors_json TEXT NOT NULL,
        network_failures_json TEXT NOT NULL,
        desktop_screenshot TEXT,
        mobile_screenshot TEXT,
        share_slug TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      INSERT INTO audit_runs VALUES (
        'legacy-1', NULL, 'https://example.com', 'manual', 'pass', 100, 1200,
        '[]', '[]', '[]', NULL, NULL, 'legacysl', '2026-01-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    // Test fresh db queue claim + stale reaper
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-db-test-"));
    const dbPath = path.join(tempDir, "phase1.db");

    // Seed v0.1 table on disk then reopen via createDatabase
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE audit_runs (
        id TEXT PRIMARY KEY,
        monitor_id TEXT,
        target_url TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        status TEXT NOT NULL,
        score INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        checks_json TEXT NOT NULL,
        console_errors_json TEXT NOT NULL,
        network_failures_json TEXT NOT NULL,
        desktop_screenshot TEXT,
        mobile_screenshot TEXT,
        share_slug TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      INSERT INTO audit_runs VALUES (
        'legacy-disk', NULL, 'https://example.com', 'manual', 'pass', 100, 900,
        '[]', '[]', '[]', NULL, NULL, 'legacy88', '2026-01-01T00:00:00.000Z'
      );
    `);
    seed.close();

    const db = createDatabase(dbPath);
    const legacyRow = getAuditRunById(db, "legacy-disk");
    assert.ok(legacyRow);
    assert.equal(legacyRow.jobStatus, "completed");
    assert.equal(legacyRow.traceArtifact, null);

    const queued = createQueuedAuditRun(db, {
      url: "https://example.com/pricing?token=secret_val&plan=pro",
      triggerSource: "manual",
    });
    assert.equal(queued.jobStatus, "queued");
    assert.equal(
      queued.targetUrl,
      "https://example.com/pricing?token=[REDACTED]&plan=pro",
    );

    const claimed = claimNextQueuedAuditRun(db);
    assert.ok(claimed);
    assert.equal(claimed.run.jobStatus, "running");
    assert.equal(
      claimed.requestOptions.rawUrl,
      "https://example.com/pricing?token=secret_val&plan=pro",
    );

    // Backdate started_at to simulate crashed worker
    db.prepare("UPDATE audit_runs SET started_at = ? WHERE id = ?").run(
      new Date(Date.now() - 120_000).toISOString(),
      queued.id,
    );
    const reapedCount = reapStaleAuditRuns(db, 60_000);
    assert.equal(reapedCount, 1);

    const resetRow = getAuditRunById(db, queued.id);
    assert.equal(resetRow?.jobStatus, "queued");
    assert.equal(resetRow?.startedAt, null);

    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

describe("SlidingWindowRateLimiter", () => {
  it("allows up to limit calls within window and blocks subsequent calls", () => {
    const limiter = new SlidingWindowRateLimiter();
    const first = limiter.check("ip:1.2.3.4", 2, 60_000);
    const second = limiter.check("ip:1.2.3.4", 2, 60_000);
    const third = limiter.check("ip:1.2.3.4", 2, 60_000);
    const otherIp = limiter.check("ip:5.6.7.8", 2, 60_000);

    assert.equal(first.allowed, true);
    assert.equal(first.remaining, 1);
    assert.equal(second.allowed, true);
    assert.equal(second.remaining, 0);
    assert.equal(third.allowed, false);
    assert.equal(third.remaining, 0);
    assert.equal(otherIp.allowed, true);
  });
});
