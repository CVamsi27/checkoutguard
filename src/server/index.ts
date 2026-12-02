import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createBrowserPool } from "./browser-pool.ts";
import { createDatabase, listMonitors } from "./db.ts";
import { createAuditQueue } from "./queue.ts";
import { createLocalArtifactStorage } from "./storage.ts";

const port = Number(process.env.PORT) || 4511;
const hostname = process.env.HOST ?? "127.0.0.1";
const allowLocalhost = process.env.ALLOW_LOCALHOST_TARGETS !== "false";
const maxConcurrent = Number(process.env.MAX_CONCURRENT_AUDITS) || 2;
const maxUsesPerBrowser = Number(process.env.MAX_USES_PER_BROWSER) || 100;
const maxJobTimeoutMs = Number(process.env.AUDIT_TIMEOUT_MS) || 20_000;
const embeddedWorkerDisabled = process.env.DISABLE_EMBEDDED_WORKER === "true";

const rootDir = path.resolve(import.meta.dirname, "../..");
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(rootDir, "data");
const artifactsDir = path.join(dataDir, "artifacts");
const dbPath = path.join(dataDir, "checkoutguard.db");

fs.mkdirSync(artifactsDir, { recursive: true });

const db = createDatabase(dbPath);
const storage = createLocalArtifactStorage(artifactsDir);
const browserPool = createBrowserPool({
  maxConcurrent,
  maxUsesPerBrowser,
});
const queue = createAuditQueue({
  db,
  artifactsDir,
  storage,
  browserPool,
  allowLocalhost,
  maxJobTimeoutMs,
  concurrency: maxConcurrent,
  autoProcess: !embeddedWorkerDisabled,
});

if (!embeddedWorkerDisabled) {
  queue.start();
}

const app = createApp({
  db,
  artifactsDir,
  allowLocalhost,
  queue,
  storage,
  browserPool,
});

const server = serve(
  {
    fetch: app.fetch,
    port,
    hostname,
  },
  (info) => {
    console.log(
      `CheckoutGuard API listening on http://${info.address}:${info.port}`,
    );
  },
);

const inFlightMonitors = new Set<string>();
const schedulerEnabled = process.env.ENABLE_SCHEDULER === "true";
let schedulerTimer: NodeJS.Timeout | null = null;

if (schedulerEnabled) {
  schedulerTimer = setInterval(async () => {
    const monitors = listMonitors(db);
    if (monitors.length === 0) return;

    const now = Date.now();
    for (const monitor of monitors) {
      if (monitor.paused) continue;
      if (inFlightMonitors.has(monitor.id)) continue;
      const lastTimestamp = monitor.lastRunAt ?? monitor.createdAt;
      const elapsedMs = now - Date.parse(lastTimestamp);
      if (
        Number.isFinite(elapsedMs) &&
        elapsedMs >= monitor.intervalMinutes * 60_000
      ) {
        inFlightMonitors.add(monitor.id);
        queue
          .enqueueMonitorAudit(monitor, "scheduled")
          .then((enqueued) => queue.waitForRun(enqueued.id))
          .catch((err) => {
            console.error(
              `[CheckoutGuard] Scheduled run failed for monitor ${monitor.id}:`,
              err,
            );
          })
          .finally(() => {
            inFlightMonitors.delete(monitor.id);
          });
      }
    }
  }, 60_000);
  schedulerTimer.unref();
}

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`\nReceived ${signal}, shutting down CheckoutGuard...`);

  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }

  const forceExit = setTimeout(() => {
    try {
      db.close();
    } catch {
      // Ignore already closed DB
    }
    process.exit(0);
  }, 25_000);
  forceExit.unref();

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  try {
    await queue.stop();
    await browserPool.close();
    db.close();
  } catch {
    // Ignore cleanup errors
  }

  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
