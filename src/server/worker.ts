import fs from "node:fs";
import path from "node:path";
import { createBrowserPool } from "./browser-pool.ts";
import { createDatabase, reapStaleAuditRuns } from "./db.ts";
import { createAuditQueue } from "./queue.ts";
import { createLocalArtifactStorage } from "./storage.ts";

const rootDir = path.resolve(import.meta.dirname, "../..");
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(rootDir, "data");
const artifactsDir = path.join(dataDir, "artifacts");
const dbPath = path.join(dataDir, "checkoutguard.db");

fs.mkdirSync(artifactsDir, { recursive: true });

const allowLocalhost = process.env.ALLOW_LOCALHOST_TARGETS !== "false";
const maxConcurrent = Number(process.env.MAX_CONCURRENT_AUDITS) || 2;
const maxUsesPerBrowser = Number(process.env.MAX_USES_PER_BROWSER) || 100;
const maxJobTimeoutMs = Number(process.env.AUDIT_TIMEOUT_MS) || 20_000;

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
  keepAlive: true,
});

const reaped = reapStaleAuditRuns(db);
if (reaped > 0) {
  console.log(`[CheckoutGuard Worker] Reaped ${reaped} stale running job(s) back to queue.`);
}

queue.start();
console.log(
  `CheckoutGuard Worker polling ${dbPath} (concurrency=${maxConcurrent}, allowLocalhost=${allowLocalhost})`,
);

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`\nReceived ${signal}, draining CheckoutGuard worker...`);

  const forceExit = setTimeout(() => {
    try {
      db.close();
    } catch {
      // Ignore already closed DB
    }
    process.exit(0);
  }, 25_000);
  forceExit.unref();

  try {
    await queue.stop();
    await browserPool.close();
    db.close();
  } catch {
    // Ignore shutdown cleanup errors
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
