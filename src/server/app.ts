import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import type {
  AlertDelivery,
  AuditRun,
  AuditStreamEvent,
  Monitor,
  TriggerSource,
} from "../shared/types.ts";
import {
  type DnsLookupFn,
  type FetchLike,
  resolveAndValidateUrl,
  runMoneyPathAudit,
  sendFailureAlert,
  UrlValidationError,
} from "./auditor.ts";
import { renderStatusBadgeSvg } from "./badge.ts";
import { createBrowserPool, type BrowserPool } from "./browser-pool.ts";
import {
  createAlertDelivery,
  createAuditRun,
  createMonitor,
  deleteMonitor,
  getAuditRunById,
  getAuditRunBySlug,
  getMonitorById,
  listAlertDeliveriesByMonitor,
  listAuditRunsByMonitor,
  listMonitors,
  updateMonitorOutcome,
} from "./db.ts";
import { createDemoRoutes } from "./demo-targets.ts";
import {
  buildTerminalStreamEvent,
  createAuditQueue,
  SlidingWindowRateLimiter,
  type AuditQueue,
} from "./queue.ts";
import { createStaticMiddleware } from "./static.ts";
import {
  ArtifactValidationError,
  createLocalArtifactStorage,
  type ArtifactStorage,
} from "./storage.ts";

export interface CreateAppOptions {
  db: DatabaseSync;
  artifactsDir: string;
  allowLocalhost?: boolean;
  fetcher?: FetchLike;
  distDir?: string;
  queue?: AuditQueue;
  storage?: ArtifactStorage;
  browserPool?: BrowserPool;
  rateLimitPerIp?: number;
  rateLimitWindowMs?: number;
  dnsLookup?: DnsLookupFn;
}

export interface ManagedHonoApp extends Hono {
  close: () => Promise<void>;
}

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "127.0.0.1";
}

export async function executeMonitorRun(params: {
  db: DatabaseSync;
  monitor: Monitor;
  triggerSource: TriggerSource;
  artifactsDir: string;
  allowLocalhost?: boolean;
  fetcher?: FetchLike;
  browserPool?: BrowserPool;
  storage?: ArtifactStorage;
  dnsLookup?: DnsLookupFn;
  timeoutMs?: number;
}): Promise<{
  monitor: Monitor;
  run: AuditRun;
  alertDelivery: AlertDelivery | null;
}> {
  const {
    db,
    monitor,
    triggerSource,
    artifactsDir,
    allowLocalhost,
    fetcher,
    browserPool,
    storage,
    dnsLookup,
    timeoutMs,
  } = params;

  const auditResult = await runMoneyPathAudit(
    {
      url: monitor.url,
      ctaText: monitor.ctaText,
      expectedPrice: monitor.expectedPrice,
      expectedCheckoutHost: monitor.expectedCheckoutHost,
      triggerSource,
      monitorId: monitor.id,
    },
    {
      artifactsDir,
      allowLocalhost,
      browserPool,
      storage,
      dnsLookup,
      timeoutMs,
    },
  );

  const savedRun = createAuditRun(db, auditResult);
  const updatedMonitor =
    updateMonitorOutcome(
      db,
      monitor.id,
      savedRun.status,
      savedRun.score,
      savedRun.createdAt,
    ) ?? monitor;

  let alertDelivery: AlertDelivery | null = null;
  if (savedRun.status === "fail" && monitor.webhookUrl) {
    const sent = await sendFailureAlert(monitor.webhookUrl, savedRun, {
      fetcher,
      allowLocalhost,
      dnsLookup,
    });
    alertDelivery = createAlertDelivery(db, {
      runId: savedRun.id,
      webhookUrl: monitor.webhookUrl,
      status: sent.status,
      httpStatus: sent.httpStatus,
      payload: sent.payload,
    });
  }

  return {
    monitor: updatedMonitor,
    run: savedRun,
    alertDelivery,
  };
}

export function createApp(options: CreateAppOptions): ManagedHonoApp {
  const app = new Hono() as ManagedHonoApp;
  const { db, allowLocalhost, fetcher, distDir, dnsLookup } = options;
  const artifactsDir = path.resolve(options.artifactsDir);

  const storage = options.storage ?? createLocalArtifactStorage(artifactsDir);

  const ownedBrowserPool = options.browserPool
    ? null
    : options.queue
      ? null
      : createBrowserPool({
          maxConcurrent: Number(process.env.MAX_CONCURRENT_AUDITS) || 2,
          maxUsesPerBrowser: Number(process.env.MAX_USES_PER_BROWSER) || 100,
        });
  const browserPool = options.browserPool ?? ownedBrowserPool ?? undefined;

  const ownedQueue = options.queue
    ? null
    : createAuditQueue({
        db,
        artifactsDir,
        storage,
        browserPool,
        allowLocalhost,
        fetcher,
        dnsLookup,
      });
  const queue = options.queue ?? ownedQueue!;

  const envRateLimit = Number(process.env.AUDIT_RATE_LIMIT_PER_IP);
  const rateLimitPerIp =
    options.rateLimitPerIp ??
    (Number.isFinite(envRateLimit) && envRateLimit > 0 ? envRateLimit : 60);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 10 * 60_000;
  const rateLimiter = new SlidingWindowRateLimiter();

  app.close = async () => {
    if (ownedQueue) {
      await ownedQueue.stop();
    }
    if (ownedBrowserPool) {
      await ownedBrowserPool.close();
    }
  };

  app.get("/api/health", (c) => {
    return c.json({
      ok: true,
      service: "checkoutguard",
      timestamp: new Date().toISOString(),
    });
  });

  app.post("/api/audits", async (c) => {
    const clientIp = resolveClientIp(c.req.raw);
    const rate = rateLimiter.check(
      `audit:${clientIp}`,
      rateLimitPerIp,
      rateLimitWindowMs,
    );
    if (!rate.allowed) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((rate.resetAt - Date.now()) / 1000),
      );
      return c.json(
        {
          error: "Rate limit exceeded for instant audits. Please try again shortly.",
          resetAt: new Date(rate.resetAt).toISOString(),
        },
        429,
        {
          "Retry-After": String(retryAfterSec),
        },
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const rawUrl = typeof body.url === "string" ? body.url : "";
    try {
      await resolveAndValidateUrl(rawUrl, { allowLocalhost, dnsLookup });
    } catch (err) {
      const message =
        err instanceof UrlValidationError ? err.message : "Invalid target URL";
      return c.json({ error: message }, 400);
    }

    try {
      const enqueued = await queue.enqueueInstantAudit({
        url: rawUrl,
        ctaText: cleanOptionalText(body.ctaText),
        expectedPrice: cleanOptionalText(body.expectedPrice),
        expectedCheckoutHost: cleanOptionalText(body.expectedCheckoutHost),
      });
      return c.json(enqueued, 202);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        return c.json({ error: err.message }, 400);
      }
      const message = err instanceof Error ? err.message : "Failed to enqueue audit";
      return c.json({ error: message }, 500);
    }
  });

  app.get("/api/audits/:id", (c) => {
    const id = c.req.param("id");
    const run = getAuditRunById(db, id);
    if (!run) {
      return c.json({ error: "Audit run not found" }, 404);
    }
    return c.json(run);
  });

  app.get("/api/audits/:id/stream", (c) => {
    const id = c.req.param("id");
    const initialRun = getAuditRunById(db, id);
    if (!initialRun) {
      return c.json({ error: "Audit run not found" }, 404);
    }

    const encoder = new TextEncoder();
    const sseHeaders = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    };

    if (
      initialRun.jobStatus === "completed" ||
      initialRun.jobStatus === "failed"
    ) {
      const payload = `data: ${JSON.stringify(buildTerminalStreamEvent(initialRun))}\n\n`;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(payload));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: sseHeaders });
    }

    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let dbPollTimer: NodeJS.Timeout | null = null;
    let abortHandler: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (dbPollTimer) {
        clearInterval(dbPollTimer);
        dbPollTimer = null;
      }
      if (abortHandler) {
        c.req.raw.signal.removeEventListener("abort", abortHandler);
        abortHandler = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let receivedAnyEvent = false;

        const closeStream = () => {
          if (closed) return;
          cleanup();
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        };

        const sendEvent = (event: AuditStreamEvent) => {
          if (closed) return;
          receivedAnyEvent = true;
          try {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
            );
          } catch {
            cleanup();
            return;
          }
          if (
            event.jobStatus === "completed" ||
            event.jobStatus === "failed"
          ) {
            closeStream();
          }
        };

        abortHandler = () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // Ignore closed stream
          }
        };
        c.req.raw.signal.addEventListener("abort", abortHandler, {
          once: true,
        });

        unsubscribe = queue.subscribe(id, sendEvent);

        if (!closed && !receivedAnyEvent) {
          sendEvent({
            runId: initialRun.id,
            shareSlug: initialRun.shareSlug,
            jobStatus: initialRun.jobStatus,
            step:
              initialRun.jobStatus === "running" ? "desktop_started" : "queued",
            message:
              initialRun.jobStatus === "running"
                ? "Audit in progress..."
                : "Audit queued for Playwright worker...",
            timestamp: initialRun.startedAt ?? initialRun.createdAt,
          });
        }

        if (!closed) {
          dbPollTimer = setInterval(() => {
            if (closed) return;
            const latest = getAuditRunById(db, id);
            if (!latest) {
              closeStream();
              return;
            }
            if (
              latest.jobStatus === "completed" ||
              latest.jobStatus === "failed"
            ) {
              sendEvent(buildTerminalStreamEvent(latest));
            }
          }, 250);
          dbPollTimer.unref();
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: sseHeaders,
    });
  });

  app.get("/api/reports/:slug", (c) => {
    const slug = c.req.param("slug");
    const run = getAuditRunBySlug(db, slug);
    if (!run) {
      return c.json({ error: "Report not found" }, 404);
    }
    return c.json(run);
  });

  app.get("/api/artifacts/:filename", async (c) => {
    const filename = c.req.param("filename");
    let contentType: string;
    let data: Buffer | null;

    try {
      contentType = storage.getContentType(filename);
      data = await storage.getArtifact(filename);
    } catch (err) {
      if (err instanceof ArtifactValidationError) {
        return c.json({ error: err.message }, 400);
      }
      const message = err instanceof Error ? err.message : "Invalid artifact path";
      return c.json({ error: message }, 400);
    }

    if (!data) {
      return c.json({ error: "Artifact not found" }, 404);
    }

    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        "content-type": contentType,
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.get("/api/monitors", (c) => {
    return c.json({ monitors: listMonitors(db) });
  });

  app.post("/api/monitors", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const name = cleanOptionalText(body.name);
    if (!name) {
      return c.json({ error: "Monitor name is required" }, 400);
    }

    const rawUrl = typeof body.url === "string" ? body.url : "";
    let validatedUrl: URL;
    try {
      validatedUrl = await resolveAndValidateUrl(rawUrl, {
        allowLocalhost,
        dnsLookup,
      });
    } catch (err) {
      const message =
        err instanceof UrlValidationError ? err.message : "Invalid monitor URL";
      return c.json({ error: message }, 400);
    }

    const webhookUrl = cleanOptionalText(body.webhookUrl);
    if (webhookUrl) {
      try {
        await resolveAndValidateUrl(webhookUrl, { allowLocalhost, dnsLookup });
      } catch (err) {
        const message =
          err instanceof UrlValidationError
            ? `Invalid webhook URL: ${err.message}`
            : "Invalid webhook URL";
        return c.json({ error: message }, 400);
      }
    }

    let intervalMinutes = 15;
    if (body.intervalMinutes !== undefined && body.intervalMinutes !== null) {
      const parsedInterval = Number(body.intervalMinutes);
      if (
        !Number.isFinite(parsedInterval) ||
        parsedInterval < 1 ||
        parsedInterval > 10080
      ) {
        return c.json(
          { error: "intervalMinutes must be between 1 and 10080" },
          400,
        );
      }
      intervalMinutes = Math.round(parsedInterval);
    }

    const created = createMonitor(db, {
      name,
      url: validatedUrl.toString(),
      ctaText: cleanOptionalText(body.ctaText),
      expectedPrice: cleanOptionalText(body.expectedPrice),
      expectedCheckoutHost: cleanOptionalText(body.expectedCheckoutHost),
      intervalMinutes,
      webhookUrl,
    });

    return c.json(created, 201);
  });

  app.delete("/api/monitors/:id", (c) => {
    const id = c.req.param("id");
    const deleted = deleteMonitor(db, id);
    if (!deleted) {
      return c.json({ error: "Monitor not found" }, 404);
    }
    return c.json({ deleted: true, id });
  });

  app.post("/api/monitors/:id/run", async (c) => {
    const id = c.req.param("id");
    const monitor = getMonitorById(db, id);
    if (!monitor) {
      return c.json({ error: "Monitor not found" }, 404);
    }

    try {
      const enqueued = await queue.enqueueMonitorAudit(monitor, "monitor");
      const result = await queue.waitForRun(enqueued.id);
      return c.json({
        monitor: result.monitor ?? getMonitorById(db, id) ?? monitor,
        run: result.run,
        alertDelivery: result.alertDelivery,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Monitor run failed";
      return c.json({ error: message }, 500);
    }
  });

  app.get("/api/monitors/:id/runs", (c) => {
    const id = c.req.param("id");
    const monitor = getMonitorById(db, id);
    if (!monitor) {
      return c.json({ error: "Monitor not found" }, 404);
    }

    const runs = listAuditRunsByMonitor(db, id, 25);
    const alertDeliveries = listAlertDeliveriesByMonitor(db, id, 25);
    return c.json({
      monitor,
      runs,
      alertDeliveries,
    });
  });

  app.get("/api/badge/:slug", (c) => {
    const slug = c.req.param("slug");
    if (!slug.endsWith(".svg")) {
      return c.json({ error: "Not found" }, 404);
    }
    const monitorId = slug.slice(0, -4);
    const monitor = getMonitorById(db, monitorId);
    if (!monitor) {
      return c.json({ error: "Monitor not found" }, 404);
    }

    const svg = renderStatusBadgeSvg(
      monitor.name,
      monitor.status,
      monitor.lastScore,
    );

    return new Response(svg, {
      status: 200,
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "no-cache, max-age=0",
      },
    });
  });

  app.route("/demo", createDemoRoutes());

  app.use("*", createStaticMiddleware({ distDir }));

  return app;
}
