import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AlertDelivery,
  AlertStatus,
  AuditCheck,
  AuditRun,
  AuditStatus,
  ConsoleErrorEntry,
  JobStatus,
  Monitor,
  MonitorStatus,
  NetworkFailureEntry,
  TriggerSource,
} from "../shared/types.ts";
import { redactSensitiveUrl } from "./ssrf.ts";

export interface CreateMonitorInput {
  name: string;
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
  intervalMinutes?: number;
  webhookUrl?: string | null;
}

export interface CreateAuditRunInput {
  id?: string;
  monitorId?: string | null;
  targetUrl: string;
  triggerSource: TriggerSource;
  jobStatus?: JobStatus;
  status: AuditStatus;
  score: number;
  durationMs: number;
  checks: AuditCheck[];
  consoleErrors: ConsoleErrorEntry[];
  networkFailures: NetworkFailureEntry[];
  desktopScreenshot: string | null;
  mobileScreenshot: string | null;
  traceArtifact?: string | null;
  errorMessage?: string | null;
  shareSlug?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt?: string;
}

export interface CreateQueuedAuditRunInput {
  id?: string;
  shareSlug?: string;
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
  triggerSource: TriggerSource;
  monitorId?: string | null;
}

export interface QueuedAuditRequestOptions {
  rawUrl?: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
}

export interface ClaimedAuditJob {
  run: AuditRun;
  requestOptions: QueuedAuditRequestOptions;
}

export interface CompleteAuditRunInput {
  status: AuditStatus;
  score: number;
  durationMs: number;
  checks: AuditCheck[];
  consoleErrors: ConsoleErrorEntry[];
  networkFailures: NetworkFailureEntry[];
  desktopScreenshot: string | null;
  mobileScreenshot: string | null;
  traceArtifact: string | null;
  completedAt?: string | null;
}

export interface CreateAlertDeliveryInput {
  runId: string;
  webhookUrl: string;
  status: AlertStatus;
  httpStatus: number | null;
  payload: Record<string, unknown>;
}

type SqlRow = Record<string, unknown>;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function mapMonitorRow(row: SqlRow): Monitor {
  return {
    id: asString(row.id),
    name: asString(row.name),
    url: asString(row.url),
    ctaText: asNullableString(row.cta_text),
    expectedPrice: asNullableString(row.expected_price),
    expectedCheckoutHost: asNullableString(row.expected_checkout_host),
    intervalMinutes: asNumber(row.interval_minutes, 15),
    webhookUrl: asNullableString(row.webhook_url),
    status: asString(row.status, "pending") as MonitorStatus,
    lastScore: asNullableNumber(row.last_score),
    lastRunAt: asNullableString(row.last_run_at),
    createdAt: asString(row.created_at),
  };
}

function mapAuditRunRow(row: SqlRow): AuditRun {
  return {
    id: asString(row.id),
    monitorId: asNullableString(row.monitor_id),
    targetUrl: asString(row.target_url),
    triggerSource: asString(row.trigger_source, "manual") as TriggerSource,
    jobStatus: asString(row.job_status, "completed") as JobStatus,
    status: asString(row.status, "fail") as AuditStatus,
    score: asNumber(row.score, 0),
    durationMs: asNumber(row.duration_ms, 0),
    checks: safeJsonParse<AuditCheck[]>(row.checks_json, []),
    consoleErrors: safeJsonParse<ConsoleErrorEntry[]>(row.console_errors_json, []),
    networkFailures: safeJsonParse<NetworkFailureEntry[]>(row.network_failures_json, []),
    desktopScreenshot: asNullableString(row.desktop_screenshot),
    mobileScreenshot: asNullableString(row.mobile_screenshot),
    traceArtifact: asNullableString(row.trace_artifact),
    errorMessage: asNullableString(row.error_message),
    shareSlug: asString(row.share_slug),
    startedAt: asNullableString(row.started_at),
    completedAt: asNullableString(row.completed_at),
    createdAt: asString(row.created_at),
  };
}

function mapAlertDeliveryRow(row: SqlRow): AlertDelivery {
  return {
    id: asString(row.id),
    runId: asString(row.run_id),
    webhookUrl: asString(row.webhook_url),
    status: asString(row.status, "failed") as AlertStatus,
    httpStatus: asNullableNumber(row.http_status),
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    createdAt: asString(row.created_at),
  };
}

function ensureAuditRunsPhase1Columns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(audit_runs)").all() as SqlRow[];
  const existing = new Set(columns.map((col) => asString(col.name)));

  const migrations: Array<[string, string]> = [
    ["job_status", "ALTER TABLE audit_runs ADD COLUMN job_status TEXT NOT NULL DEFAULT 'completed'"],
    ["trace_artifact", "ALTER TABLE audit_runs ADD COLUMN trace_artifact TEXT"],
    ["error_message", "ALTER TABLE audit_runs ADD COLUMN error_message TEXT"],
    ["started_at", "ALTER TABLE audit_runs ADD COLUMN started_at TEXT"],
    ["completed_at", "ALTER TABLE audit_runs ADD COLUMN completed_at TEXT"],
    ["request_options_json", "ALTER TABLE audit_runs ADD COLUMN request_options_json TEXT"],
  ];

  for (const [colName, ddl] of migrations) {
    if (!existing.has(colName)) {
      db.exec(ddl);
    }
  }
}

export function createDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS monitors (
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

    CREATE TABLE IF NOT EXISTS audit_runs (
      id TEXT PRIMARY KEY,
      monitor_id TEXT REFERENCES monitors(id) ON DELETE CASCADE,
      target_url TEXT NOT NULL,
      trigger_source TEXT NOT NULL,
      job_status TEXT NOT NULL DEFAULT 'completed',
      status TEXT NOT NULL,
      score INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      checks_json TEXT NOT NULL,
      console_errors_json TEXT NOT NULL,
      network_failures_json TEXT NOT NULL,
      desktop_screenshot TEXT,
      mobile_screenshot TEXT,
      trace_artifact TEXT,
      error_message TEXT,
      share_slug TEXT NOT NULL UNIQUE,
      started_at TEXT,
      completed_at TEXT,
      request_options_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_deliveries (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
      webhook_url TEXT NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  ensureAuditRunsPhase1Columns(db);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_audit_runs_monitor_created
      ON audit_runs(monitor_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_audit_runs_queue
      ON audit_runs(job_status, created_at ASC)
      WHERE job_status = 'queued';

    CREATE INDEX IF NOT EXISTS idx_alert_deliveries_run_created
      ON alert_deliveries(run_id, created_at DESC);
  `);

  return db;
}

export function generateShareSlug(): string {
  return crypto.randomBytes(6).toString("base64url");
}

export function createMonitor(db: DatabaseSync, input: CreateMonitorInput): Monitor {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const intervalMinutes = Math.max(1, Math.round(input.intervalMinutes ?? 15));

  const stmt = db.prepare(`
    INSERT INTO monitors (
      id, name, url, cta_text, expected_price, expected_checkout_host,
      interval_minutes, webhook_url, status, last_score, last_run_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)
  `);

  stmt.run(
    id,
    input.name,
    input.url,
    input.ctaText ?? null,
    input.expectedPrice ?? null,
    input.expectedCheckoutHost ?? null,
    intervalMinutes,
    input.webhookUrl ?? null,
    createdAt,
  );

  const created = getMonitorById(db, id);
  if (!created) {
    throw new Error("Failed to read newly created monitor");
  }
  return created;
}

export function listMonitors(db: DatabaseSync): Monitor[] {
  const rows = db
    .prepare("SELECT * FROM monitors ORDER BY created_at DESC, rowid DESC")
    .all() as SqlRow[];
  return rows.map(mapMonitorRow);
}

export function getMonitorById(db: DatabaseSync, id: string): Monitor | null {
  const row = db
    .prepare("SELECT * FROM monitors WHERE id = ?")
    .get(id) as SqlRow | undefined;
  return row ? mapMonitorRow(row) : null;
}

export function updateMonitorOutcome(
  db: DatabaseSync,
  id: string,
  status: MonitorStatus,
  score: number,
  runAt: string,
): Monitor | null {
  db.prepare(`
    UPDATE monitors
    SET status = ?, last_score = ?, last_run_at = ?
    WHERE id = ?
  `).run(status, score, runAt, id);

  return getMonitorById(db, id);
}

export function deleteMonitor(db: DatabaseSync, id: string): boolean {
  const result = db.prepare("DELETE FROM monitors WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function createAuditRun(db: DatabaseSync, input: CreateAuditRunInput): AuditRun {
  const id = input.id ?? crypto.randomUUID();
  const shareSlug = input.shareSlug ?? generateShareSlug();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const jobStatus = input.jobStatus ?? "completed";
  const startedAt = input.startedAt ?? createdAt;
  const completedAt =
    input.completedAt ??
    (jobStatus === "completed" || jobStatus === "failed" ? createdAt : null);

  db.prepare(`
    INSERT INTO audit_runs (
      id, monitor_id, target_url, trigger_source, job_status, status, score, duration_ms,
      checks_json, console_errors_json, network_failures_json,
      desktop_screenshot, mobile_screenshot, trace_artifact, error_message,
      share_slug, started_at, completed_at, request_options_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    id,
    input.monitorId ?? null,
    redactSensitiveUrl(input.targetUrl),
    input.triggerSource,
    jobStatus,
    input.status,
    input.score,
    input.durationMs,
    JSON.stringify(input.checks),
    JSON.stringify(input.consoleErrors),
    JSON.stringify(input.networkFailures),
    input.desktopScreenshot,
    input.mobileScreenshot,
    input.traceArtifact ?? null,
    input.errorMessage ?? null,
    shareSlug,
    startedAt,
    completedAt,
    createdAt,
  );

  const created = getAuditRunById(db, id);
  if (!created) {
    throw new Error("Failed to read newly created audit run");
  }
  return created;
}

export function createQueuedAuditRun(
  db: DatabaseSync,
  input: CreateQueuedAuditRunInput,
): AuditRun {
  const id = input.id ?? crypto.randomUUID();
  const shareSlug = input.shareSlug ?? generateShareSlug();
  const createdAt = new Date().toISOString();
  const storedTargetUrl = redactSensitiveUrl(input.url);
  const requestOptions: QueuedAuditRequestOptions = {
    rawUrl: input.url,
    ctaText: input.ctaText ?? null,
    expectedPrice: input.expectedPrice ?? null,
    expectedCheckoutHost: input.expectedCheckoutHost ?? null,
  };

  db.prepare(`
    INSERT INTO audit_runs (
      id, monitor_id, target_url, trigger_source, job_status, status, score, duration_ms,
      checks_json, console_errors_json, network_failures_json,
      desktop_screenshot, mobile_screenshot, trace_artifact, error_message,
      share_slug, started_at, completed_at, request_options_json, created_at
    ) VALUES (?, ?, ?, ?, 'queued', 'fail', 0, 0, '[]', '[]', '[]', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, ?)
  `).run(
    id,
    input.monitorId ?? null,
    storedTargetUrl,
    input.triggerSource,
    shareSlug,
    JSON.stringify(requestOptions),
    createdAt,
  );

  const created = getAuditRunById(db, id);
  if (!created) {
    throw new Error("Failed to read newly queued audit run");
  }
  return created;
}

export function claimNextQueuedAuditRun(db: DatabaseSync): ClaimedAuditJob | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const candidate = db
      .prepare(`
        SELECT id FROM audit_runs
        WHERE job_status = 'queued'
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1
      `)
      .get() as SqlRow | undefined;

    if (!candidate) {
      db.exec("COMMIT");
      return null;
    }

    const id = asString(candidate.id);
    const startedAt = new Date().toISOString();
    const updateResult = db
      .prepare(`
        UPDATE audit_runs
        SET job_status = 'running', started_at = ?, error_message = NULL
        WHERE id = ? AND job_status = 'queued'
      `)
      .run(startedAt, id);

    if (Number(updateResult.changes) === 0) {
      db.exec("COMMIT");
      return null;
    }

    const updated = db
      .prepare("SELECT * FROM audit_runs WHERE id = ?")
      .get(id) as SqlRow | undefined;

    db.exec("COMMIT");
    if (!updated) {
      return null;
    }

    return {
      run: mapAuditRunRow(updated),
      requestOptions: safeJsonParse<QueuedAuditRequestOptions>(
        updated.request_options_json,
        {},
      ),
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failures
    }
    throw err;
  }
}

export function completeAuditRun(
  db: DatabaseSync,
  id: string,
  result: CompleteAuditRunInput,
): AuditRun | null {
  const completedAt = result.completedAt ?? new Date().toISOString();
  db.prepare(`
    UPDATE audit_runs
    SET
      job_status = 'completed',
      status = ?,
      score = ?,
      duration_ms = ?,
      checks_json = ?,
      console_errors_json = ?,
      network_failures_json = ?,
      desktop_screenshot = ?,
      mobile_screenshot = ?,
      trace_artifact = ?,
      error_message = NULL,
      completed_at = ?,
      request_options_json = NULL
    WHERE id = ?
  `).run(
    result.status,
    result.score,
    result.durationMs,
    JSON.stringify(result.checks),
    JSON.stringify(result.consoleErrors),
    JSON.stringify(result.networkFailures),
    result.desktopScreenshot,
    result.mobileScreenshot,
    result.traceArtifact,
    completedAt,
    id,
  );

  return getAuditRunById(db, id);
}

export function failAuditRun(
  db: DatabaseSync,
  id: string,
  errorMessage: string,
  durationMs: number,
): AuditRun | null {
  const completedAt = new Date().toISOString();
  db.prepare(`
    UPDATE audit_runs
    SET
      job_status = 'failed',
      status = 'fail',
      duration_ms = ?,
      error_message = ?,
      completed_at = ?,
      request_options_json = NULL
    WHERE id = ?
  `).run(Math.max(0, Math.round(durationMs)), errorMessage, completedAt, id);

  return getAuditRunById(db, id);
}

export function reapStaleAuditRuns(
  db: DatabaseSync,
  staleAfterMs = 60_000,
): number {
  const cutoffIso = new Date(Date.now() - staleAfterMs).toISOString();
  const result = db
    .prepare(`
      UPDATE audit_runs
      SET job_status = 'queued', started_at = NULL
      WHERE job_status = 'running'
        AND COALESCE(started_at, created_at) < ?
    `)
    .run(cutoffIso);

  return Number(result.changes);
}

export function getAuditRunById(db: DatabaseSync, id: string): AuditRun | null {
  const row = db
    .prepare("SELECT * FROM audit_runs WHERE id = ?")
    .get(id) as SqlRow | undefined;
  return row ? mapAuditRunRow(row) : null;
}

export function getAuditRunBySlug(db: DatabaseSync, slug: string): AuditRun | null {
  const row = db
    .prepare("SELECT * FROM audit_runs WHERE share_slug = ?")
    .get(slug) as SqlRow | undefined;
  return row ? mapAuditRunRow(row) : null;
}

export function listAuditRunsByMonitor(
  db: DatabaseSync,
  monitorId: string,
  limit = 25,
): AuditRun[] {
  const rows = db
    .prepare(`
      SELECT * FROM audit_runs
      WHERE monitor_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `)
    .all(monitorId, limit) as SqlRow[];
  return rows.map(mapAuditRunRow);
}

export function createAlertDelivery(
  db: DatabaseSync,
  input: CreateAlertDeliveryInput,
): AlertDelivery {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  db.prepare(`
    INSERT INTO alert_deliveries (
      id, run_id, webhook_url, status, http_status, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.runId,
    input.webhookUrl,
    input.status,
    input.httpStatus,
    JSON.stringify(input.payload),
    createdAt,
  );

  const row = db
    .prepare("SELECT * FROM alert_deliveries WHERE id = ?")
    .get(id) as SqlRow | undefined;
  if (!row) {
    throw new Error("Failed to read newly created alert delivery");
  }
  return mapAlertDeliveryRow(row);
}

export function getAlertDeliveryByRunId(
  db: DatabaseSync,
  runId: string,
): AlertDelivery | null {
  const row = db
    .prepare(`
      SELECT * FROM alert_deliveries
      WHERE run_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `)
    .get(runId) as SqlRow | undefined;
  return row ? mapAlertDeliveryRow(row) : null;
}

export function listAlertDeliveriesByMonitor(
  db: DatabaseSync,
  monitorId: string,
  limit = 25,
): AlertDelivery[] {
  const rows = db
    .prepare(`
      SELECT ad.*
      FROM alert_deliveries ad
      INNER JOIN audit_runs ar ON ar.id = ad.run_id
      WHERE ar.monitor_id = ?
      ORDER BY ad.created_at DESC, ad.rowid DESC
      LIMIT ?
    `)
    .all(monitorId, limit) as SqlRow[];
  return rows.map(mapAlertDeliveryRow);
}
