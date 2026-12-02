import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import type {
  AlertDelivery,
  AuditRun,
  Monitor,
  TriggerSource,
} from "../shared/types.ts";
import {
  type FetchLike,
  runMoneyPathAudit,
  sendFailureAlert,
  UrlValidationError,
  validateTargetUrl,
} from "./auditor.ts";
import { renderStatusBadgeSvg } from "./badge.ts";
import {
  createAlertDelivery,
  createAuditRun,
  createMonitor,
  deleteMonitor,
  getAuditRunBySlug,
  getMonitorById,
  listAlertDeliveriesByMonitor,
  listAuditRunsByMonitor,
  listMonitors,
  updateMonitorOutcome,
} from "./db.ts";
import { createDemoRoutes } from "./demo-targets.ts";
import { createStaticMiddleware } from "./static.ts";

export interface CreateAppOptions {
  db: DatabaseSync;
  artifactsDir: string;
  allowLocalhost?: boolean;
  fetcher?: FetchLike;
  distDir?: string;
}

const ARTIFACT_BASENAME_RE = /^[a-zA-Z0-9._-]+\.png$/;

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function executeMonitorRun(params: {
  db: DatabaseSync;
  monitor: Monitor;
  triggerSource: TriggerSource;
  artifactsDir: string;
  allowLocalhost?: boolean;
  fetcher?: FetchLike;
}): Promise<{
  monitor: Monitor;
  run: AuditRun;
  alertDelivery: AlertDelivery | null;
}> {
  const { db, monitor, triggerSource, artifactsDir, allowLocalhost, fetcher } =
    params;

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
    const sent = await sendFailureAlert(monitor.webhookUrl, savedRun, fetcher);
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

export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const { db, allowLocalhost, fetcher, distDir } = options;
  const artifactsDir = path.resolve(options.artifactsDir);
  fs.mkdirSync(artifactsDir, { recursive: true });

  app.get("/api/health", (c) => {
    return c.json({
      ok: true,
      service: "checkoutguard",
      timestamp: new Date().toISOString(),
    });
  });

  app.post("/api/audits", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const rawUrl = typeof body.url === "string" ? body.url : "";
    try {
      validateTargetUrl(rawUrl, { allowLocalhost });
    } catch (err) {
      const message =
        err instanceof UrlValidationError ? err.message : "Invalid target URL";
      return c.json({ error: message }, 400);
    }

    try {
      const result = await runMoneyPathAudit(
        {
          url: rawUrl,
          ctaText: cleanOptionalText(body.ctaText),
          expectedPrice: cleanOptionalText(body.expectedPrice),
          expectedCheckoutHost: cleanOptionalText(body.expectedCheckoutHost),
          triggerSource: "manual",
          monitorId: null,
        },
        {
          artifactsDir,
          allowLocalhost,
        },
      );

      const saved = createAuditRun(db, result);
      return c.json(saved, 201);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        return c.json({ error: err.message }, 400);
      }
      const message = err instanceof Error ? err.message : "Audit failed";
      return c.json({ error: message }, 500);
    }
  });

  app.get("/api/reports/:slug", (c) => {
    const slug = c.req.param("slug");
    const run = getAuditRunBySlug(db, slug);
    if (!run) {
      return c.json({ error: "Report not found" }, 404);
    }
    return c.json(run);
  });

  app.get("/api/artifacts/:filename", (c) => {
    const filename = c.req.param("filename");
    if (!ARTIFACT_BASENAME_RE.test(filename)) {
      return c.json({ error: "Invalid artifact filename" }, 400);
    }

    const resolved = path.resolve(artifactsDir, filename);
    if (!resolved.startsWith(artifactsDir + path.sep)) {
      return c.json({ error: "Invalid artifact path" }, 400);
    }

    if (!fs.existsSync(resolved)) {
      return c.json({ error: "Artifact not found" }, 404);
    }

    const data = fs.readFileSync(resolved);
    return new Response(data, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=3600",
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
      validatedUrl = validateTargetUrl(rawUrl, { allowLocalhost });
    } catch (err) {
      const message =
        err instanceof UrlValidationError ? err.message : "Invalid monitor URL";
      return c.json({ error: message }, 400);
    }

    const webhookUrl = cleanOptionalText(body.webhookUrl);
    if (webhookUrl) {
      try {
        validateTargetUrl(webhookUrl, { allowLocalhost });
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
      const result = await executeMonitorRun({
        db,
        monitor,
        triggerSource: "monitor",
        artifactsDir,
        allowLocalhost,
        fetcher,
      });
      return c.json(result);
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
