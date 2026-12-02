import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AlertChannelKind,
  AlertChannelPublicView,
  AlertDelivery,
  AlertEventType,
  AlertStatus,
  AuditCheck,
  AuditRun,
  AuditStatus,
  AuthUser,
  AuthWorkspace,
  ConsoleErrorEntry,
  JobStatus,
  Monitor,
  MonitorStatus,
  NetworkFailureEntry,
  PlanTier,
  TriggerSource,
  UpdateMonitorInput,
} from "../shared/types.ts";
import { redactSensitiveUrl } from "./ssrf.ts";

export interface CreateMonitorInput {
  workspaceId?: string | null;
  name: string;
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
  intervalMinutes?: number;
  flapThreshold?: number;
  cooldownMinutes?: number;
  paused?: boolean;
  webhookUrl?: string | null;
}

export interface CreateAuditRunInput {
  id?: string;
  workspaceId?: string | null;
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
  isPublic?: boolean;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt?: string;
}

export interface CreateQueuedAuditRunInput {
  id?: string;
  shareSlug?: string;
  workspaceId?: string | null;
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
  triggerSource: TriggerSource;
  monitorId?: string | null;
  isPublic?: boolean;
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
  channelId?: string | null;
  eventType?: AlertEventType;
  webhookUrl: string;
  status: AlertStatus;
  httpStatus: number | null;
  attemptCount?: number;
  payload: Record<string, unknown>;
}

export interface AlertChannelRecord extends AlertChannelPublicView {
  configEncrypted: string;
}

export interface CreateAlertChannelInput {
  id?: string;
  workspaceId: string;
  kind: AlertChannelKind;
  name: string;
  configEncrypted: string;
  configMasked: string;
  enabled?: boolean;
}

export interface MonitorFlapUpdate {
  status: MonitorStatus;
  lastScore: number;
  lastRunAt: string;
  consecutiveFailures: number;
  incidentOpen: boolean;
  lastAlertedAt: string | null;
}

type SqlRow = Record<string, unknown>;
type SqlParam = string | number | bigint | Uint8Array | null;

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

function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    if (value === "1" || value.toLowerCase() === "true") return true;
    if (value === "0" || value.toLowerCase() === "false") return false;
  }
  return fallback;
}

function mapMonitorRow(row: SqlRow): Monitor {
  return {
    id: asString(row.id),
    workspaceId: asNullableString(row.workspace_id),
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
    consecutiveFailures: asNumber(row.consecutive_failures, 0),
    flapThreshold: asNumber(row.flap_threshold, 2),
    cooldownMinutes: asNumber(row.cooldown_minutes, 30),
    lastAlertedAt: asNullableString(row.last_alerted_at),
    incidentOpen: asBoolean(row.incident_open, false),
    paused: asBoolean(row.paused, false),
    createdAt: asString(row.created_at),
  };
}

function mapAuditRunRow(row: SqlRow): AuditRun {
  return {
    id: asString(row.id),
    workspaceId: asNullableString(row.workspace_id),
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
    isPublic: asBoolean(row.is_public, true),
    startedAt: asNullableString(row.started_at),
    completedAt: asNullableString(row.completed_at),
    createdAt: asString(row.created_at),
  };
}

function mapAlertDeliveryRow(row: SqlRow): AlertDelivery {
  return {
    id: asString(row.id),
    runId: asString(row.run_id),
    channelId: asNullableString(row.channel_id),
    eventType: asString(row.event_type, "monitor.failed") as AlertEventType,
    webhookUrl: asString(row.webhook_url),
    status: asString(row.status, "failed") as AlertStatus,
    httpStatus: asNullableNumber(row.http_status),
    attemptCount: asNumber(row.attempt_count, 1),
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    createdAt: asString(row.created_at),
  };
}

function mapAlertChannelPublicRow(row: SqlRow): AlertChannelPublicView {
  return {
    id: asString(row.id),
    workspaceId: asString(row.workspace_id),
    kind: asString(row.kind) as AlertChannelKind,
    name: asString(row.name),
    configMasked: asString(row.config_masked),
    enabled: asBoolean(row.enabled, true),
    createdAt: asString(row.created_at),
  };
}

function mapAlertChannelRecordRow(row: SqlRow): AlertChannelRecord {
  return {
    ...mapAlertChannelPublicRow(row),
    configEncrypted: asString(row.config_encrypted),
  };
}

function mapUserRow(row: SqlRow): AuthUser {
  return {
    id: asString(row.id),
    email: asString(row.email),
    name: asNullableString(row.name),
    createdAt: asString(row.created_at),
  };
}

function mapWorkspaceRow(row: SqlRow): AuthWorkspace {
  return {
    id: asString(row.id),
    name: asString(row.name),
    slug: asString(row.slug),
    planTier: asString(row.plan_tier, "free") as PlanTier,
    ownerUserId: asString(row.owner_user_id),
    createdAt: asString(row.created_at),
  };
}

function ensureTableColumns(
  db: DatabaseSync,
  tableName: string,
  migrations: Array<[string, string]>,
): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as SqlRow[];
  const existing = new Set(columns.map((col) => asString(col.name)));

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

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      plan_tier TEXT NOT NULL DEFAULT 'free',
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_magic_links (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      name TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_channels (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      config_encrypted TEXT NOT NULL,
      config_masked TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitors (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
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
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      flap_threshold INTEGER NOT NULL DEFAULT 2,
      cooldown_minutes INTEGER NOT NULL DEFAULT 30,
      last_alerted_at TEXT,
      incident_open INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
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
      is_public INTEGER NOT NULL DEFAULT 1,
      started_at TEXT,
      completed_at TEXT,
      request_options_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_deliveries (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
      channel_id TEXT REFERENCES alert_channels(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL DEFAULT 'monitor.failed',
      webhook_url TEXT NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  ensureTableColumns(db, "monitors", [
    ["workspace_id", "ALTER TABLE monitors ADD COLUMN workspace_id TEXT"],
    ["consecutive_failures", "ALTER TABLE monitors ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0"],
    ["flap_threshold", "ALTER TABLE monitors ADD COLUMN flap_threshold INTEGER NOT NULL DEFAULT 2"],
    ["cooldown_minutes", "ALTER TABLE monitors ADD COLUMN cooldown_minutes INTEGER NOT NULL DEFAULT 30"],
    ["last_alerted_at", "ALTER TABLE monitors ADD COLUMN last_alerted_at TEXT"],
    ["incident_open", "ALTER TABLE monitors ADD COLUMN incident_open INTEGER NOT NULL DEFAULT 0"],
    ["paused", "ALTER TABLE monitors ADD COLUMN paused INTEGER NOT NULL DEFAULT 0"],
  ]);

  ensureTableColumns(db, "audit_runs", [
    ["job_status", "ALTER TABLE audit_runs ADD COLUMN job_status TEXT NOT NULL DEFAULT 'completed'"],
    ["trace_artifact", "ALTER TABLE audit_runs ADD COLUMN trace_artifact TEXT"],
    ["error_message", "ALTER TABLE audit_runs ADD COLUMN error_message TEXT"],
    ["started_at", "ALTER TABLE audit_runs ADD COLUMN started_at TEXT"],
    ["completed_at", "ALTER TABLE audit_runs ADD COLUMN completed_at TEXT"],
    ["request_options_json", "ALTER TABLE audit_runs ADD COLUMN request_options_json TEXT"],
    ["workspace_id", "ALTER TABLE audit_runs ADD COLUMN workspace_id TEXT"],
    ["is_public", "ALTER TABLE audit_runs ADD COLUMN is_public INTEGER NOT NULL DEFAULT 1"],
  ]);

  ensureTableColumns(db, "alert_deliveries", [
    ["channel_id", "ALTER TABLE alert_deliveries ADD COLUMN channel_id TEXT"],
    ["event_type", "ALTER TABLE alert_deliveries ADD COLUMN event_type TEXT NOT NULL DEFAULT 'monitor.failed'"],
    ["attempt_count", "ALTER TABLE alert_deliveries ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 1"],
  ]);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_monitors_workspace
      ON monitors(workspace_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_audit_runs_workspace
      ON audit_runs(workspace_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_audit_runs_monitor_created
      ON audit_runs(monitor_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_audit_runs_queue
      ON audit_runs(job_status, created_at ASC)
      WHERE job_status = 'queued';

    CREATE INDEX IF NOT EXISTS idx_alert_deliveries_run_created
      ON alert_deliveries(run_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_alert_channels_workspace
      ON alert_channels(workspace_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_auth_magic_links_token_hash
      ON auth_magic_links(token_hash);

    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
      ON auth_sessions(user_id, expires_at DESC);
  `);

  return db;
}

export function generateShareSlug(): string {
  return crypto.randomBytes(6).toString("base64url");
}

export function ensureDefaultLocalWorkspace(db: DatabaseSync): {
  user: AuthUser;
  workspace: AuthWorkspace;
} {
  const email = "local@checkoutguard.local";
  const now = new Date().toISOString();

  let userRow = db
    .prepare("SELECT * FROM users WHERE email = ?")
    .get(email) as SqlRow | undefined;

  if (!userRow) {
    const userId = "00000000-0000-4000-8000-000000000001";
    db.prepare(
      "INSERT OR IGNORE INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)",
    ).run(userId, email, "Local Operator", now);
    userRow = db
      .prepare("SELECT * FROM users WHERE email = ?")
      .get(email) as SqlRow | undefined;
  }

  if (!userRow) {
    throw new Error("Failed to resolve default local user");
  }
  const user = mapUserRow(userRow);

  let wsRow = db
    .prepare(
      `SELECT w.* FROM workspaces w
       INNER JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = ?
       ORDER BY w.created_at ASC
       LIMIT 1`,
    )
    .get(user.id) as SqlRow | undefined;

  if (!wsRow) {
    const workspaceId = "00000000-0000-4000-8000-000000000002";
    db.prepare(
      `INSERT OR IGNORE INTO workspaces (id, name, slug, plan_tier, owner_user_id, created_at)
       VALUES (?, ?, ?, 'free', ?, ?)`,
    ).run(workspaceId, "Local Workspace", "local-workspace", user.id, now);
    db.prepare(
      `INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at)
       VALUES (?, ?, 'owner', ?)`,
    ).run(workspaceId, user.id, now);
    wsRow = db
      .prepare("SELECT * FROM workspaces WHERE id = ?")
      .get(workspaceId) as SqlRow | undefined;
  }

  if (!wsRow) {
    throw new Error("Failed to resolve default local workspace");
  }

  return {
    user,
    workspace: mapWorkspaceRow(wsRow),
  };
}

export function createMonitor(db: DatabaseSync, input: CreateMonitorInput): Monitor {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const intervalMinutes = Math.max(1, Math.min(10080, Math.round(input.intervalMinutes ?? 15)));
  const flapThreshold = Math.max(1, Math.min(10, Math.round(input.flapThreshold ?? 2)));
  const cooldownMinutes = Math.max(0, Math.min(10080, Math.round(input.cooldownMinutes ?? 30)));
  const paused = input.paused ? 1 : 0;

  const stmt = db.prepare(`
    INSERT INTO monitors (
      id, workspace_id, name, url, cta_text, expected_price, expected_checkout_host,
      interval_minutes, webhook_url, status, last_score, last_run_at,
      consecutive_failures, flap_threshold, cooldown_minutes, last_alerted_at,
      incident_open, paused, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, ?, ?, NULL, 0, ?, ?)
  `);

  stmt.run(
    id,
    input.workspaceId ?? null,
    input.name,
    input.url,
    input.ctaText ?? null,
    input.expectedPrice ?? null,
    input.expectedCheckoutHost ?? null,
    intervalMinutes,
    input.webhookUrl ?? null,
    flapThreshold,
    cooldownMinutes,
    paused,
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

export function listMonitorsForWorkspace(
  db: DatabaseSync,
  workspaceId: string,
): Monitor[] {
  const rows = db
    .prepare(
      "SELECT * FROM monitors WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .all(workspaceId) as SqlRow[];
  return rows.map(mapMonitorRow);
}

export function getMonitorById(db: DatabaseSync, id: string): Monitor | null {
  const row = db
    .prepare("SELECT * FROM monitors WHERE id = ?")
    .get(id) as SqlRow | undefined;
  return row ? mapMonitorRow(row) : null;
}

export function getMonitorByIdForWorkspace(
  db: DatabaseSync,
  id: string,
  workspaceId: string,
): Monitor | null {
  const row = db
    .prepare("SELECT * FROM monitors WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as SqlRow | undefined;
  return row ? mapMonitorRow(row) : null;
}

export function updateMonitor(
  db: DatabaseSync,
  id: string,
  workspaceId: string,
  patch: UpdateMonitorInput,
): Monitor | null {
  const existing = getMonitorByIdForWorkspace(db, id, workspaceId);
  if (!existing) {
    return null;
  }

  const clauses: string[] = [];
  const values: SqlParam[] = [];

  if (patch.name !== undefined) {
    clauses.push("name = ?");
    values.push(patch.name);
  }
  if (patch.url !== undefined) {
    clauses.push("url = ?");
    values.push(patch.url);
  }
  if (patch.ctaText !== undefined) {
    clauses.push("cta_text = ?");
    values.push(patch.ctaText);
  }
  if (patch.expectedPrice !== undefined) {
    clauses.push("expected_price = ?");
    values.push(patch.expectedPrice);
  }
  if (patch.expectedCheckoutHost !== undefined) {
    clauses.push("expected_checkout_host = ?");
    values.push(patch.expectedCheckoutHost);
  }
  if (patch.intervalMinutes !== undefined) {
    clauses.push("interval_minutes = ?");
    values.push(Math.max(1, Math.min(10080, Math.round(patch.intervalMinutes))));
  }
  if (patch.flapThreshold !== undefined) {
    clauses.push("flap_threshold = ?");
    values.push(Math.max(1, Math.min(10, Math.round(patch.flapThreshold))));
  }
  if (patch.cooldownMinutes !== undefined) {
    clauses.push("cooldown_minutes = ?");
    values.push(Math.max(0, Math.min(10080, Math.round(patch.cooldownMinutes))));
  }
  if (patch.paused !== undefined) {
    clauses.push("paused = ?");
    values.push(patch.paused ? 1 : 0);
  }
  if (patch.webhookUrl !== undefined) {
    clauses.push("webhook_url = ?");
    values.push(patch.webhookUrl);
  }

  if (clauses.length === 0) {
    return existing;
  }

  values.push(id, workspaceId);
  db.prepare(
    `UPDATE monitors SET ${clauses.join(", ")} WHERE id = ? AND workspace_id = ?`,
  ).run(...values);

  return getMonitorByIdForWorkspace(db, id, workspaceId);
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

export function updateMonitorFlapState(
  db: DatabaseSync,
  id: string,
  state: MonitorFlapUpdate,
): Monitor | null {
  db.prepare(`
    UPDATE monitors
    SET
      status = ?,
      last_score = ?,
      last_run_at = ?,
      consecutive_failures = ?,
      incident_open = ?,
      last_alerted_at = ?
    WHERE id = ?
  `).run(
    state.status,
    state.lastScore,
    state.lastRunAt,
    state.consecutiveFailures,
    state.incidentOpen ? 1 : 0,
    state.lastAlertedAt,
    id,
  );

  return getMonitorById(db, id);
}

export function deleteMonitor(db: DatabaseSync, id: string): boolean {
  const result = db.prepare("DELETE FROM monitors WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function deleteMonitorForWorkspace(
  db: DatabaseSync,
  id: string,
  workspaceId: string,
): boolean {
  const result = db
    .prepare("DELETE FROM monitors WHERE id = ? AND workspace_id = ?")
    .run(id, workspaceId);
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
  const isPublic = input.isPublic === undefined ? 1 : input.isPublic ? 1 : 0;

  db.prepare(`
    INSERT INTO audit_runs (
      id, workspace_id, monitor_id, target_url, trigger_source, job_status, status, score, duration_ms,
      checks_json, console_errors_json, network_failures_json,
      desktop_screenshot, mobile_screenshot, trace_artifact, error_message,
      share_slug, is_public, started_at, completed_at, request_options_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    id,
    input.workspaceId ?? null,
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
    isPublic,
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
  const isPublic = input.isPublic === undefined ? 1 : input.isPublic ? 1 : 0;
  const requestOptions: QueuedAuditRequestOptions = {
    rawUrl: input.url,
    ctaText: input.ctaText ?? null,
    expectedPrice: input.expectedPrice ?? null,
    expectedCheckoutHost: input.expectedCheckoutHost ?? null,
  };

  db.prepare(`
    INSERT INTO audit_runs (
      id, workspace_id, monitor_id, target_url, trigger_source, job_status, status, score, duration_ms,
      checks_json, console_errors_json, network_failures_json,
      desktop_screenshot, mobile_screenshot, trace_artifact, error_message,
      share_slug, is_public, started_at, completed_at, request_options_json, created_at
    ) VALUES (?, ?, ?, ?, ?, 'queued', 'fail', 0, 0, '[]', '[]', '[]', NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, ?, ?)
  `).run(
    id,
    input.workspaceId ?? null,
    input.monitorId ?? null,
    storedTargetUrl,
    input.triggerSource,
    shareSlug,
    isPublic,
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
  const eventType = input.eventType ?? "monitor.failed";
  const attemptCount = Math.max(1, Math.round(input.attemptCount ?? 1));

  db.prepare(`
    INSERT INTO alert_deliveries (
      id, run_id, channel_id, event_type, webhook_url, status, http_status, attempt_count, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.runId,
    input.channelId ?? null,
    eventType,
    input.webhookUrl,
    input.status,
    input.httpStatus,
    attemptCount,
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

export function listAlertDeliveriesByRunId(
  db: DatabaseSync,
  runId: string,
): AlertDelivery[] {
  const rows = db
    .prepare(`
      SELECT * FROM alert_deliveries
      WHERE run_id = ?
      ORDER BY created_at ASC, rowid ASC
    `)
    .all(runId) as SqlRow[];
  return rows.map(mapAlertDeliveryRow);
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

export function createAlertChannel(
  db: DatabaseSync,
  input: CreateAlertChannelInput,
): AlertChannelPublicView {
  const id = input.id ?? crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const enabled = input.enabled === false ? 0 : 1;

  db.prepare(`
    INSERT INTO alert_channels (
      id, workspace_id, kind, name, config_encrypted, config_masked, enabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.workspaceId,
    input.kind,
    input.name,
    input.configEncrypted,
    input.configMasked,
    enabled,
    createdAt,
  );

  const created = getAlertChannelByIdForWorkspace(db, id, input.workspaceId);
  if (!created) {
    throw new Error("Failed to read newly created alert channel");
  }
  return {
    id: created.id,
    workspaceId: created.workspaceId,
    kind: created.kind,
    name: created.name,
    configMasked: created.configMasked,
    enabled: created.enabled,
    createdAt: created.createdAt,
  };
}

export function listAlertChannelsForWorkspace(
  db: DatabaseSync,
  workspaceId: string,
): AlertChannelPublicView[] {
  const rows = db
    .prepare(
      `SELECT id, workspace_id, kind, name, config_masked, enabled, created_at
       FROM alert_channels
       WHERE workspace_id = ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(workspaceId) as SqlRow[];
  return rows.map(mapAlertChannelPublicRow);
}

export function listEnabledAlertChannelsForWorkspace(
  db: DatabaseSync,
  workspaceId: string,
): AlertChannelRecord[] {
  const rows = db
    .prepare(
      `SELECT *
       FROM alert_channels
       WHERE workspace_id = ? AND enabled = 1
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId) as SqlRow[];
  return rows.map(mapAlertChannelRecordRow);
}

export function getAlertChannelByIdForWorkspace(
  db: DatabaseSync,
  id: string,
  workspaceId: string,
): AlertChannelRecord | null {
  const row = db
    .prepare(
      "SELECT * FROM alert_channels WHERE id = ? AND workspace_id = ?",
    )
    .get(id, workspaceId) as SqlRow | undefined;
  return row ? mapAlertChannelRecordRow(row) : null;
}

export function deleteAlertChannelForWorkspace(
  db: DatabaseSync,
  id: string,
  workspaceId: string,
): boolean {
  const result = db
    .prepare("DELETE FROM alert_channels WHERE id = ? AND workspace_id = ?")
    .run(id, workspaceId);
  return Number(result.changes) > 0;
}
