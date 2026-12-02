export const AUDIT_STATUS = {
  PASS: "pass",
  WARN: "warn",
  FAIL: "fail",
} as const;

export type AuditStatus = (typeof AUDIT_STATUS)[keyof typeof AUDIT_STATUS];

export const MONITOR_STATUS = {
  PENDING: "pending",
  PASS: "pass",
  WARN: "warn",
  FAIL: "fail",
} as const;

export type MonitorStatus = (typeof MONITOR_STATUS)[keyof typeof MONITOR_STATUS];

export type TriggerSource = "manual" | "monitor" | "scheduled";

export type AlertStatus = "sent" | "failed";

export type CheckId =
  | "availability"
  | "console_network"
  | "cta_desktop"
  | "cta_mobile"
  | "pricing"
  | "checkout_handshake";

export interface AuditCheck {
  id: CheckId;
  label: string;
  status: AuditStatus;
  weight: number;
  score: number;
  summary: string;
  details?: string;
}

export interface ConsoleErrorEntry {
  viewport: "desktop" | "mobile";
  source: "console.error" | "pageerror";
  message: string;
}

export interface NetworkFailureEntry {
  viewport: "desktop" | "mobile";
  url: string;
  method: string;
  resourceType: string;
  status: number | null;
  errorText: string;
}

export interface AuditRun {
  id: string;
  monitorId: string | null;
  targetUrl: string;
  triggerSource: TriggerSource;
  status: AuditStatus;
  score: number;
  durationMs: number;
  checks: AuditCheck[];
  consoleErrors: ConsoleErrorEntry[];
  networkFailures: NetworkFailureEntry[];
  desktopScreenshot: string | null;
  mobileScreenshot: string | null;
  shareSlug: string;
  createdAt: string;
}

export interface Monitor {
  id: string;
  name: string;
  url: string;
  ctaText: string | null;
  expectedPrice: string | null;
  expectedCheckoutHost: string | null;
  intervalMinutes: number;
  webhookUrl: string | null;
  status: MonitorStatus;
  lastScore: number | null;
  lastRunAt: string | null;
  createdAt: string;
}

export interface AlertDelivery {
  id: string;
  runId: string;
  webhookUrl: string;
  status: AlertStatus;
  httpStatus: number | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface MonitorRunsResponse {
  monitor: Monitor;
  runs: AuditRun[];
  alertDeliveries: AlertDelivery[];
}

export interface RunMonitorResponse {
  monitor: Monitor;
  run: AuditRun;
  alertDelivery: AlertDelivery | null;
}
