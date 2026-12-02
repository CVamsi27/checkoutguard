import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp, executeMonitorRun } from "./app.ts";
import { createDatabase, listMonitors } from "./db.ts";

const port = Number(process.env.PORT) || 4511;
const hostname = process.env.HOST ?? "127.0.0.1";

const rootDir = path.resolve(import.meta.dirname, "../..");
const dataDir = path.join(rootDir, "data");
const artifactsDir = path.join(dataDir, "artifacts");
const dbPath = path.join(dataDir, "checkoutguard.db");

fs.mkdirSync(artifactsDir, { recursive: true });

const db = createDatabase(dbPath);
const app = createApp({
  db,
  artifactsDir,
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
      if (inFlightMonitors.has(monitor.id)) continue;
      const lastTimestamp = monitor.lastRunAt ?? monitor.createdAt;
      const elapsedMs = now - Date.parse(lastTimestamp);
      if (Number.isFinite(elapsedMs) && elapsedMs >= monitor.intervalMinutes * 60_000) {
        inFlightMonitors.add(monitor.id);
        executeMonitorRun({
          db,
          monitor,
          triggerSource: "scheduled",
          artifactsDir,
        })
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
function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`\nReceived ${signal}, shutting down CheckoutGuard...`);

  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }

  server.close(() => {
    try {
      db.close();
    } catch {
      // Ignore already closed DB
    }
    process.exit(0);
  });

  const forceExit = setTimeout(() => {
    try {
      db.close();
    } catch {
      // Ignore
    }
    process.exit(0);
  }, 5000);
  forceExit.unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
