import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import type {
  AlertChannelKind,
  AlertDelivery,
  AuditRun,
  AuditStreamEvent,
  AuthMode,
  Monitor,
  TriggerSource,
  UpdateMonitorInput,
} from "../shared/types.ts";
import { dispatchChannelAlert } from "./alerts/dispatcher.ts";
import {
  type DnsLookupFn,
  type FetchLike,
  resolveAndValidateUrl,
  runMoneyPathAudit,
  UrlValidationError,
} from "./auditor.ts";
import {
  AuthValidationError,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  getContextWorkspaceSession,
  requestMagicLink,
  requireWorkspaceSession,
  resolveAuthMode,
  revokeSession,
  verifyMagicLink,
  verifySameOriginCsrf,
} from "./auth.ts";
import { renderStatusBadgeSvg } from "./badge.ts";
import { createBrowserPool, type BrowserPool } from "./browser-pool.ts";
import {
  decryptChannelConfig,
  encryptChannelConfig,
  maskChannelConfig,
} from "./crypto.ts";
import {
  createAlertChannel,
  createAuditRun,
  createMonitor,
  deleteAlertChannelForWorkspace,
  deleteMonitorForWorkspace,
  getAlertChannelByIdForWorkspace,
  getAuditRunById,
  getAuditRunBySlug,
  getMonitorById,
  getMonitorByIdForWorkspace,
  listAlertChannelsForWorkspace,
  listAlertDeliveriesByMonitor,
  listAuditRunsByMonitor,
  listMonitorsForWorkspace,
  updateMonitor,
} from "./db.ts";
import { createDemoRoutes } from "./demo-targets.ts";
import {
  buildTerminalStreamEvent,
  createAuditQueue,
  evaluateMonitorRunOutcome,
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
  authMode?: AuthMode;
  sessionSecret?: string;
  masterKey?: string | Buffer;
  retryDelaysMs?: number[];
  resendApiKey?: string;
}

export interface ManagedHonoApp extends Hono {
  close: () => Promise<void>;
}

const VALID_CHANNEL_KINDS = new Set<AlertChannelKind>([
  "slack",
  "discord",
  "telegram",
  "email",
  "webhook",
]);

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

function parseBoundedInteger(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`${field} must be between ${min} and ${max}`);
  }
  return Math.round(num);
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
  masterKey?: string | Buffer;
  retryDelaysMs?: number[];
  resendApiKey?: string;
  timeoutMs?: number;
}): Promise<{
  monitor: Monitor;
  run: AuditRun;
  alertDelivery: AlertDelivery | null;
  alertDeliveries: AlertDelivery[];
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
    masterKey,
    retryDelaysMs,
    resendApiKey,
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

  const savedRun = createAuditRun(db, {
    ...auditResult,
    workspaceId: monitor.workspaceId,
    isPublic: true,
  });

  const outcome = await evaluateMonitorRunOutcome({
    db,
    monitor,
    run: savedRun,
    fetcher,
    allowLocalhost,
    dnsLookup,
    masterKey,
    retryDelaysMs,
    resendApiKey,
  });

  return {
    monitor: outcome.monitor,
    run: savedRun,
    alertDelivery: outcome.alertDelivery,
    alertDeliveries: outcome.alertDeliveries,
  };
}

export function createApp(options: CreateAppOptions): ManagedHonoApp {
  const app = new Hono() as ManagedHonoApp;
  const {
    db,
    allowLocalhost,
    fetcher,
    distDir,
    dnsLookup,
    masterKey,
    retryDelaysMs,
    resendApiKey,
  } = options;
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
        masterKey,
        retryDelaysMs,
        resendApiKey,
      });
  const queue = options.queue ?? ownedQueue!;

  const envRateLimit = Number(process.env.AUDIT_RATE_LIMIT_PER_IP);
  const rateLimitPerIp =
    options.rateLimitPerIp ??
    (Number.isFinite(envRateLimit) && envRateLimit > 0 ? envRateLimit : 60);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 10 * 60_000;
  const rateLimiter = new SlidingWindowRateLimiter();

  const workspaceAuth = requireWorkspaceSession({
    db,
    authMode: options.authMode,
    sessionSecret: options.sessionSecret,
  });

  app.close = async () => {
    if (ownedQueue) {
      await ownedQueue.stop();
    }
    if (ownedBrowserPool) {
      await ownedBrowserPool.close();
    }
  };

  // --- Public health & audit endpoints ---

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
    if (!run || !run.isPublic) {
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

  // --- Auth endpoints ---

  app.post("/api/auth/request-link", async (c) => {
    if (!verifySameOriginCsrf(c.req.raw)) {
      return c.json(
        { error: "Cross-origin mutating request blocked (CSRF Origin mismatch)" },
        403,
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    try {
      const email = typeof body.email === "string" ? body.email : "";
      const name = cleanOptionalText(body.name);
      const link = requestMagicLink(db, { email, name });

      return c.json({
        ok: true,
        expiresAt: link.expiresAt,
        ...(process.env.NODE_ENV !== "production"
          ? { devToken: link.rawToken }
          : {}),
      });
    } catch (err) {
      if (err instanceof AuthValidationError) {
        return c.json({ error: err.message }, err.statusCode);
      }
      const message =
        err instanceof Error ? err.message : "Failed to create magic link";
      return c.json({ error: message }, 500);
    }
  });

  app.post("/api/auth/verify", async (c) => {
    if (!verifySameOriginCsrf(c.req.raw)) {
      return c.json(
        { error: "Cross-origin mutating request blocked (CSRF Origin mismatch)" },
        403,
      );
    }

    let rawToken = c.req.query("token") ?? "";
    if (!rawToken) {
      try {
        const body = (await c.req.json()) as Record<string, unknown>;
        if (typeof body.token === "string") {
          rawToken = body.token;
        }
      } catch {
        // Ignore empty body when query token is absent
      }
    }

    try {
      const verified = verifyMagicLink(db, rawToken, options.sessionSecret);
      c.header("Set-Cookie", buildSessionCookieHeader(verified.sessionCookieValue));
      return c.json({
        ok: true,
        user: verified.user,
        workspace: verified.workspace,
        role: verified.role,
        expiresAt: verified.expiresAt,
      });
    } catch (err) {
      if (err instanceof AuthValidationError) {
        return c.json({ error: err.message }, err.statusCode);
      }
      const message =
        err instanceof Error ? err.message : "Failed to verify magic link";
      return c.json({ error: message }, 500);
    }
  });

  app.get("/api/auth/me", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    return c.json({
      user: session.user,
      workspace: session.workspace,
      role: session.role,
      authMode: session.authMode ?? resolveAuthMode(options.authMode),
    });
  });

  app.post("/api/auth/logout", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    if (session.authMode !== "none") {
      revokeSession(db, session.sessionId);
    }
    c.header("Set-Cookie", buildClearSessionCookieHeader());
    return c.json({ ok: true });
  });

  // --- Workspace-protected Monitor endpoints ---

  app.get("/api/monitors", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    return c.json({
      monitors: listMonitorsForWorkspace(db, session.workspace.id),
    });
  });

  app.post("/api/monitors", workspaceAuth, async (c) => {
    const session = getContextWorkspaceSession(c);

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
    let flapThreshold = 2;
    let cooldownMinutes = 30;
    try {
      if (body.intervalMinutes !== undefined && body.intervalMinutes !== null) {
        intervalMinutes = parseBoundedInteger(
          body.intervalMinutes,
          "intervalMinutes",
          1,
          10080,
        );
      }
      if (body.flapThreshold !== undefined && body.flapThreshold !== null) {
        flapThreshold = parseBoundedInteger(
          body.flapThreshold,
          "flapThreshold",
          1,
          10,
        );
      }
      if (body.cooldownMinutes !== undefined && body.cooldownMinutes !== null) {
        cooldownMinutes = parseBoundedInteger(
          body.cooldownMinutes,
          "cooldownMinutes",
          0,
          10080,
        );
      }
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid monitor setting" },
        400,
      );
    }

    if (body.paused !== undefined && typeof body.paused !== "boolean") {
      return c.json({ error: "paused must be a boolean" }, 400);
    }

    const created = createMonitor(db, {
      workspaceId: session.workspace.id,
      name,
      url: validatedUrl.toString(),
      ctaText: cleanOptionalText(body.ctaText),
      expectedPrice: cleanOptionalText(body.expectedPrice),
      expectedCheckoutHost: cleanOptionalText(body.expectedCheckoutHost),
      intervalMinutes,
      flapThreshold,
      cooldownMinutes,
      paused: body.paused === true,
      webhookUrl,
    });

    return c.json(created, 201);
  });

  app.patch("/api/monitors/:id", workspaceAuth, async (c) => {
    const session = getContextWorkspaceSession(c);
    const id = c.req.param("id");
    const existing = getMonitorByIdForWorkspace(db, id, session.workspace.id);
    if (!existing) {
      return c.json({ error: "Monitor not found" }, 404);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const patch: UpdateMonitorInput = {};

    if (body.name !== undefined) {
      const cleaned = cleanOptionalText(body.name);
      if (!cleaned) {
        return c.json({ error: "Monitor name cannot be empty" }, 400);
      }
      patch.name = cleaned;
    }

    if (body.url !== undefined) {
      const rawUrl = typeof body.url === "string" ? body.url : "";
      try {
        const validated = await resolveAndValidateUrl(rawUrl, {
          allowLocalhost,
          dnsLookup,
        });
        patch.url = validated.toString();
      } catch (err) {
        const message =
          err instanceof UrlValidationError ? err.message : "Invalid monitor URL";
        return c.json({ error: message }, 400);
      }
    }

    if (body.ctaText !== undefined) {
      patch.ctaText = cleanOptionalText(body.ctaText);
    }
    if (body.expectedPrice !== undefined) {
      patch.expectedPrice = cleanOptionalText(body.expectedPrice);
    }
    if (body.expectedCheckoutHost !== undefined) {
      patch.expectedCheckoutHost = cleanOptionalText(body.expectedCheckoutHost);
    }

    if (body.webhookUrl !== undefined) {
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
      patch.webhookUrl = webhookUrl;
    }

    try {
      if (body.intervalMinutes !== undefined && body.intervalMinutes !== null) {
        patch.intervalMinutes = parseBoundedInteger(
          body.intervalMinutes,
          "intervalMinutes",
          1,
          10080,
        );
      }
      if (body.flapThreshold !== undefined && body.flapThreshold !== null) {
        patch.flapThreshold = parseBoundedInteger(
          body.flapThreshold,
          "flapThreshold",
          1,
          10,
        );
      }
      if (body.cooldownMinutes !== undefined && body.cooldownMinutes !== null) {
        patch.cooldownMinutes = parseBoundedInteger(
          body.cooldownMinutes,
          "cooldownMinutes",
          0,
          10080,
        );
      }
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid monitor setting" },
        400,
      );
    }

    if (body.paused !== undefined) {
      if (typeof body.paused !== "boolean") {
        return c.json({ error: "paused must be a boolean" }, 400);
      }
      patch.paused = body.paused;
    }

    const updated = updateMonitor(db, id, session.workspace.id, patch);
    if (!updated) {
      return c.json({ error: "Monitor not found" }, 404);
    }

    return c.json(updated);
  });

  app.delete("/api/monitors/:id", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    const id = c.req.param("id");
    const deleted = deleteMonitorForWorkspace(db, id, session.workspace.id);
    if (!deleted) {
      return c.json({ error: "Monitor not found" }, 404);
    }
    return c.json({ deleted: true, id });
  });

  app.post("/api/monitors/:id/run", workspaceAuth, async (c) => {
    const session = getContextWorkspaceSession(c);
    const id = c.req.param("id");
    const monitor = getMonitorByIdForWorkspace(db, id, session.workspace.id);
    if (!monitor) {
      return c.json({ error: "Monitor not found" }, 404);
    }

    try {
      const enqueued = await queue.enqueueMonitorAudit(monitor, "monitor");
      const result = await queue.waitForRun(enqueued.id);
      return c.json({
        monitor:
          result.monitor ??
          getMonitorByIdForWorkspace(db, id, session.workspace.id) ??
          monitor,
        run: result.run,
        alertDelivery: result.alertDelivery,
        alertDeliveries: result.alertDeliveries,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Monitor run failed";
      return c.json({ error: message }, 500);
    }
  });

  app.get("/api/monitors/:id/runs", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    const id = c.req.param("id");
    const monitor = getMonitorByIdForWorkspace(db, id, session.workspace.id);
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

  // --- Workspace-protected Alert Channels endpoints ---

  app.get("/api/alert-channels", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    return c.json({
      channels: listAlertChannelsForWorkspace(db, session.workspace.id),
    });
  });

  app.post("/api/alert-channels", workspaceAuth, async (c) => {
    const session = getContextWorkspaceSession(c);

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const rawKind = typeof body.kind === "string" ? body.kind.trim() : "";
    if (!VALID_CHANNEL_KINDS.has(rawKind as AlertChannelKind)) {
      return c.json(
        {
          error:
            "kind must be one of: slack, discord, telegram, email, webhook",
        },
        400,
      );
    }
    const kind = rawKind as AlertChannelKind;

    const name = cleanOptionalText(body.name);
    if (!name) {
      return c.json({ error: "Channel name is required" }, 400);
    }

    const rawConfig = body.config;
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
      return c.json({ error: "Channel config object is required" }, 400);
    }
    const cfg = rawConfig as Record<string, unknown>;

    let normalizedConfig: Record<string, unknown>;
    let generatedSecret: string | undefined;

    try {
      if (kind === "slack" || kind === "discord") {
        const rawWebhookUrl = cleanOptionalText(cfg.webhookUrl ?? cfg.url) ?? "";
        const validated = await resolveAndValidateUrl(rawWebhookUrl, {
          allowLocalhost,
          dnsLookup,
        });
        normalizedConfig = { webhookUrl: validated.toString() };
      } else if (kind === "telegram") {
        const botToken = cleanOptionalText(cfg.botToken);
        const chatId =
          cfg.chatId !== undefined && cfg.chatId !== null
            ? String(cfg.chatId).trim()
            : "";
        if (!botToken || !/^[a-zA-Z0-9:_-]+$/.test(botToken)) {
          return c.json(
            { error: "A valid Telegram botToken is required" },
            400,
          );
        }
        if (!chatId) {
          return c.json({ error: "Telegram chatId is required" }, 400);
        }
        normalizedConfig = { botToken, chatId };
      } else if (kind === "email") {
        const to = (cleanOptionalText(cfg.to ?? cfg.email) ?? "").toLowerCase();
        if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
          return c.json(
            { error: "A valid recipient email address (config.to) is required" },
            400,
          );
        }
        const from = cleanOptionalText(cfg.from);
        normalizedConfig = { to, ...(from ? { from } : {}) };
      } else {
        const rawUrl = cleanOptionalText(cfg.url ?? cfg.webhookUrl) ?? "";
        const validated = await resolveAndValidateUrl(rawUrl, {
          allowLocalhost,
          dnsLookup,
        });
        const providedSecret = cleanOptionalText(cfg.secret);
        const secret =
          providedSecret ??
          ((generatedSecret = `whsec_${crypto.randomBytes(24).toString("hex")}`),
          generatedSecret);
        normalizedConfig = { url: validated.toString(), secret };
      }
    } catch (err) {
      const message =
        err instanceof UrlValidationError ? err.message : "Invalid channel config";
      return c.json({ error: message }, 400);
    }

    const channelId = crypto.randomUUID();
    const configEncrypted = encryptChannelConfig(
      normalizedConfig,
      session.workspace.id,
      channelId,
      masterKey,
    );
    const configMasked = maskChannelConfig(kind, normalizedConfig);

    const created = createAlertChannel(db, {
      id: channelId,
      workspaceId: session.workspace.id,
      kind,
      name,
      configEncrypted,
      configMasked,
      enabled: body.enabled !== false,
    });

    return c.json(
      {
        ...created,
        ...(generatedSecret ? { signingSecret: generatedSecret } : {}),
      },
      201,
    );
  });

  app.delete("/api/alert-channels/:id", workspaceAuth, (c) => {
    const session = getContextWorkspaceSession(c);
    const id = c.req.param("id");
    const deleted = deleteAlertChannelForWorkspace(db, id, session.workspace.id);
    if (!deleted) {
      return c.json({ error: "Alert channel not found" }, 404);
    }
    return c.json({ deleted: true, id });
  });

  app.post("/api/alert-channels/:id/test", workspaceAuth, async (c) => {
    const session = getContextWorkspaceSession(c);
    const id = c.req.param("id");
    const channel = getAlertChannelByIdForWorkspace(db, id, session.workspace.id);
    if (!channel) {
      return c.json({ error: "Alert channel not found" }, 404);
    }

    let decryptedConfig: Record<string, unknown>;
    try {
      decryptedConfig = decryptChannelConfig(
        channel.configEncrypted,
        session.workspace.id,
        channel.id,
        masterKey,
      );
    } catch {
      return c.json({ error: "Failed to decrypt channel credentials" }, 500);
    }

    const result = await dispatchChannelAlert(
      {
        kind: channel.kind,
        config: decryptedConfig,
        eventType: "channel.test",
        monitor: {
          id: "channel-test",
          name: channel.name,
          url: "https://checkoutguard.local/demo/healthy-saas",
          status: "pass",
          lastScore: 100,
        },
        channelName: channel.name,
      },
      {
        fetcher,
        allowLocalhost,
        dnsLookup,
        retryDelaysMs,
        resendApiKey,
      },
    );

    return c.json({
      ok: result.status === "sent",
      channel: {
        id: channel.id,
        workspaceId: channel.workspaceId,
        kind: channel.kind,
        name: channel.name,
        configMasked: channel.configMasked,
        enabled: channel.enabled,
        createdAt: channel.createdAt,
      },
      delivery: {
        status: result.status,
        httpStatus: result.httpStatus,
        attemptCount: result.attemptCount,
        eventType: "channel.test",
        payload: result.payload,
      },
    });
  });

  app.route("/demo", createDemoRoutes());

  app.use("*", createStaticMiddleware({ distDir }));

  return app;
}
