import type { DatabaseSync } from "node:sqlite";
import type {
  AlertDelivery,
  AlertEventType,
  AuditRun,
  AuditStreamEvent,
  EnqueueAuditResponse,
  Monitor,
  TriggerSource,
} from "../shared/types.ts";
import { dispatchChannelAlert } from "./alerts/dispatcher.ts";
import {
  runMoneyPathAudit,
  type DnsLookupFn,
  type FetchLike,
} from "./auditor.ts";
import type { BrowserPool } from "./browser-pool.ts";
import { decryptChannelConfig } from "./crypto.ts";
import {
  claimNextQueuedAuditRun,
  completeAuditRun,
  createAlertDelivery,
  createQueuedAuditRun,
  failAuditRun,
  getAuditRunById,
  getMonitorById,
  listAlertDeliveriesByRunId,
  listEnabledAlertChannelsForWorkspace,
  reapStaleAuditRuns,
  updateMonitorFlapState,
  type ClaimedAuditJob,
} from "./db.ts";
import { redactSensitiveUrl } from "./ssrf.ts";
import type { ArtifactStorage } from "./storage.ts";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  check(key: string, limit: number, windowMs: number): RateLimitResult {
    const now = Date.now();
    const windowStart = now - windowMs;
    const normalizedLimit = Math.max(1, Math.floor(limit));

    if (this.hits.size > 10_000) {
      for (const [entryKey, timestamps] of this.hits.entries()) {
        const recent = timestamps.filter((ts) => ts > windowStart);
        if (recent.length === 0) {
          this.hits.delete(entryKey);
        } else {
          this.hits.set(entryKey, recent);
        }
      }
    }

    const existing = this.hits.get(key) ?? [];
    const active = existing.filter((ts) => ts > windowStart);

    if (active.length >= normalizedLimit) {
      this.hits.set(key, active);
      const oldest = active[0] ?? now;
      return {
        allowed: false,
        remaining: 0,
        resetAt: oldest + windowMs,
      };
    }

    active.push(now);
    this.hits.set(key, active);
    const oldest = active[0] ?? now;
    return {
      allowed: true,
      remaining: Math.max(0, normalizedLimit - active.length),
      resetAt: oldest + windowMs,
    };
  }
}

export interface EnqueueInstantAuditInput {
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
}

export interface WaitForRunResult {
  monitor: Monitor | null;
  run: AuditRun;
  alertDelivery: AlertDelivery | null;
  alertDeliveries: AlertDelivery[];
}

export type AuditStreamListener = (event: AuditStreamEvent) => void;

export interface AuditQueueOptions {
  db: DatabaseSync;
  artifactsDir: string;
  storage?: ArtifactStorage;
  browserPool?: BrowserPool;
  allowLocalhost?: boolean;
  fetcher?: FetchLike;
  dnsLookup?: DnsLookupFn;
  masterKey?: string | Buffer;
  retryDelaysMs?: number[];
  resendApiKey?: string;
  pollIntervalMs?: number;
  maxJobTimeoutMs?: number;
  staleAfterMs?: number;
  concurrency?: number;
  autoProcess?: boolean;
  keepAlive?: boolean;
}

export interface AuditQueue {
  enqueueInstantAudit(input: EnqueueInstantAuditInput): Promise<EnqueueAuditResponse>;
  enqueueMonitorAudit(
    monitor: Monitor,
    triggerSource: TriggerSource,
  ): Promise<EnqueueAuditResponse>;
  processNextJob(): Promise<boolean>;
  subscribe(runId: string, listener: AuditStreamListener): () => void;
  waitForRun(runId: string, timeoutMs?: number): Promise<WaitForRunResult>;
  start(): void;
  stop(): Promise<void>;
}

interface RunWaiter {
  resolve: (value: WaitForRunResult) => void;
  reject: (err: Error) => void;
}

export interface EvaluateMonitorOptions {
  db: DatabaseSync;
  monitor: Monitor;
  run: AuditRun;
  fetcher?: FetchLike;
  allowLocalhost?: boolean;
  dnsLookup?: DnsLookupFn;
  masterKey?: string | Buffer;
  retryDelaysMs?: number[];
  resendApiKey?: string;
  nowMs?: number;
}

export async function evaluateMonitorRunOutcome(
  options: EvaluateMonitorOptions,
): Promise<{
  monitor: Monitor;
  alertDelivery: AlertDelivery | null;
  alertDeliveries: AlertDelivery[];
}> {
  const { db, monitor, run } = options;
  const nowMs = options.nowMs ?? Date.now();
  const runAt = run.completedAt ?? run.createdAt;

  let nextConsecutiveFailures = monitor.consecutiveFailures;
  let nextIncidentOpen = monitor.incidentOpen;
  let nextLastAlertedAt = monitor.lastAlertedAt;
  let eventTypeToSend: AlertEventType | null = null;

  if (run.status === "fail") {
    nextConsecutiveFailures = monitor.consecutiveFailures + 1;
    const flapThreshold = Math.max(1, monitor.flapThreshold || 2);
    const cooldownMinutes = Math.max(0, monitor.cooldownMinutes ?? 30);
    const lastAlertedMs = monitor.lastAlertedAt
      ? Date.parse(monitor.lastAlertedAt)
      : Number.NaN;
    const cooldownElapsed =
      !monitor.lastAlertedAt ||
      !Number.isFinite(lastAlertedMs) ||
      nowMs - lastAlertedMs >= cooldownMinutes * 60_000;

    if (
      nextConsecutiveFailures >= flapThreshold &&
      (!monitor.incidentOpen || cooldownElapsed)
    ) {
      eventTypeToSend = "monitor.failed";
      nextIncidentOpen = true;
      nextLastAlertedAt = new Date(nowMs).toISOString();
    }
  } else if (run.status === "pass") {
    nextConsecutiveFailures = 0;
    if (monitor.incidentOpen) {
      eventTypeToSend = "monitor.recovered";
      nextIncidentOpen = false;
    }
  } else {
    nextConsecutiveFailures = 0;
  }

  const updatedMonitor =
    updateMonitorFlapState(db, monitor.id, {
      status: run.status,
      lastScore: run.score,
      lastRunAt: runAt,
      consecutiveFailures: nextConsecutiveFailures,
      incidentOpen: nextIncidentOpen,
      lastAlertedAt: nextLastAlertedAt,
    }) ?? monitor;

  const alertDeliveries: AlertDelivery[] = [];

  if (eventTypeToSend !== null) {
    const dispatchOptions = {
      fetcher: options.fetcher,
      allowLocalhost: options.allowLocalhost,
      dnsLookup: options.dnsLookup,
      retryDelaysMs: options.retryDelaysMs,
      resendApiKey: options.resendApiKey,
    };

    if (updatedMonitor.workspaceId) {
      const channels = listEnabledAlertChannelsForWorkspace(
        db,
        updatedMonitor.workspaceId,
      );

      for (const channel of channels) {
        let decryptedConfig: Record<string, unknown>;
        try {
          decryptedConfig = decryptChannelConfig(
            channel.configEncrypted,
            updatedMonitor.workspaceId,
            channel.id,
            options.masterKey,
          );
        } catch {
          const failedDelivery = createAlertDelivery(db, {
            runId: run.id,
            channelId: channel.id,
            eventType: eventTypeToSend,
            webhookUrl: channel.configMasked,
            status: "failed",
            httpStatus: null,
            attemptCount: 1,
            payload: {
              event: eventTypeToSend,
              error: "Failed to decrypt channel credentials",
            },
          });
          alertDeliveries.push(failedDelivery);
          continue;
        }

        const sent = await dispatchChannelAlert(
          {
            kind: channel.kind,
            config: decryptedConfig,
            eventType: eventTypeToSend,
            monitor: updatedMonitor,
            run,
            channelName: channel.name,
          },
          dispatchOptions,
        );

        const delivery = createAlertDelivery(db, {
          runId: run.id,
          channelId: channel.id,
          eventType: eventTypeToSend,
          webhookUrl: channel.configMasked,
          status: sent.status,
          httpStatus: sent.httpStatus,
          attemptCount: sent.attemptCount,
          payload: sent.payload,
        });
        alertDeliveries.push(delivery);
      }
    }

    if (updatedMonitor.webhookUrl) {
      const sent = await dispatchChannelAlert(
        {
          kind: "webhook",
          config: { url: updatedMonitor.webhookUrl },
          eventType: eventTypeToSend,
          monitor: updatedMonitor,
          run,
        },
        dispatchOptions,
      );

      const delivery = createAlertDelivery(db, {
        runId: run.id,
        channelId: null,
        eventType: eventTypeToSend,
        webhookUrl: redactSensitiveUrl(updatedMonitor.webhookUrl),
        status: sent.status,
        httpStatus: sent.httpStatus,
        attemptCount: sent.attemptCount,
        payload: sent.payload,
      });
      alertDeliveries.push(delivery);
    }
  }

  return {
    monitor: updatedMonitor,
    alertDelivery: alertDeliveries[0] ?? null,
    alertDeliveries,
  };
}

export function buildTerminalStreamEvent(run: AuditRun): AuditStreamEvent {
  if (run.jobStatus === "failed") {
    return {
      runId: run.id,
      shareSlug: run.shareSlug,
      jobStatus: "failed",
      step: "failed",
      message: run.errorMessage ?? "Audit job failed",
      timestamp: run.completedAt ?? new Date().toISOString(),
      score: run.score,
      status: run.status,
    };
  }
  return {
    runId: run.id,
    shareSlug: run.shareSlug,
    jobStatus: "completed",
    step: "completed",
    message: `Audit completed (${run.status.toUpperCase()} ${run.score}/100)`,
    timestamp: run.completedAt ?? new Date().toISOString(),
    score: run.score,
    status: run.status,
  };
}

export function createAuditQueue(options: AuditQueueOptions): AuditQueue {
  const {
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
  } = options;

  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 200);
  const maxJobTimeoutMs = Math.max(1000, options.maxJobTimeoutMs ?? 20_000);
  const staleAfterMs = Math.max(1000, options.staleAfterMs ?? 60_000);
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const autoProcess = options.autoProcess ?? true;
  const keepAlive = options.keepAlive ?? false;

  const subscribers = new Map<string, Set<AuditStreamListener>>();
  const eventHistory = new Map<string, AuditStreamEvent[]>();
  const waiters = new Map<string, Set<RunWaiter>>();
  const inFlightJobs = new Set<Promise<void>>();

  let pollTimer: NodeJS.Timeout | null = null;
  let reaperTimer: NodeJS.Timeout | null = null;
  let stopping = false;
  let drainScheduled = false;

  const trimHistoryIfNeeded = () => {
    if (eventHistory.size <= 500) return;
    const oldestKey = eventHistory.keys().next().value;
    if (oldestKey) {
      eventHistory.delete(oldestKey);
    }
  };

  const emitEvent = (event: AuditStreamEvent) => {
    const history = eventHistory.get(event.runId) ?? [];
    history.push(event);
    eventHistory.set(event.runId, history);
    trimHistoryIfNeeded();

    const listeners = subscribers.get(event.runId);
    if (listeners) {
      for (const listener of Array.from(listeners)) {
        try {
          listener(event);
        } catch {
          // Ignore subscriber listener errors
        }
      }
      if (event.jobStatus === "completed" || event.jobStatus === "failed") {
        subscribers.delete(event.runId);
      }
    }
  };

  const resolveRunWaiters = (runId: string, result: WaitForRunResult) => {
    const set = waiters.get(runId);
    if (!set) return;
    waiters.delete(runId);
    for (const waiter of set) {
      waiter.resolve(result);
    }
  };

  const rejectRunWaiters = (runId: string, err: Error) => {
    const set = waiters.get(runId);
    if (!set) return;
    waiters.delete(runId);
    for (const waiter of set) {
      waiter.reject(err);
    }
  };

  const buildEnqueueResponse = (run: AuditRun): EnqueueAuditResponse => ({
    id: run.id,
    shareSlug: run.shareSlug,
    jobStatus: "queued",
    targetUrl: run.targetUrl,
    streamUrl: `/api/audits/${run.id}/stream`,
    reportUrl: `/report/${run.shareSlug}`,
  });

  async function executeClaimedJob(claimed: ClaimedAuditJob): Promise<void> {
    const { run, requestOptions } = claimed;
    const targetUrl = requestOptions.rawUrl ?? run.targetUrl;
    const jobStartedMs = Date.now();

    try {
      const result = await runMoneyPathAudit(
        {
          url: targetUrl,
          ctaText: requestOptions.ctaText ?? null,
          expectedPrice: requestOptions.expectedPrice ?? null,
          expectedCheckoutHost: requestOptions.expectedCheckoutHost ?? null,
          triggerSource: run.triggerSource,
          monitorId: run.monitorId,
          workspaceId: run.workspaceId,
          isPublic: run.isPublic,
        },
        {
          artifactsDir,
          allowLocalhost,
          timeoutMs: maxJobTimeoutMs,
          runId: run.id,
          shareSlug: run.shareSlug,
          browserPool,
          storage,
          dnsLookup,
          onStep: (step, message) => {
            emitEvent({
              runId: run.id,
              shareSlug: run.shareSlug,
              jobStatus: "running",
              step,
              message,
              timestamp: new Date().toISOString(),
            });
          },
        },
      );

      const completedRun = completeAuditRun(db, run.id, result) ?? result;

      let updatedMonitor: Monitor | null = null;
      let alertDelivery: AlertDelivery | null = null;
      let alertDeliveries: AlertDelivery[] = [];

      if (completedRun.monitorId) {
        const existingMonitor = getMonitorById(db, completedRun.monitorId);
        if (existingMonitor) {
          const outcome = await evaluateMonitorRunOutcome({
            db,
            monitor: existingMonitor,
            run: completedRun,
            fetcher,
            allowLocalhost,
            dnsLookup,
            masterKey,
            retryDelaysMs,
            resendApiKey,
          });
          updatedMonitor = outcome.monitor;
          alertDelivery = outcome.alertDelivery;
          alertDeliveries = outcome.alertDeliveries;
        }
      }

      emitEvent(buildTerminalStreamEvent(completedRun));
      resolveRunWaiters(run.id, {
        monitor: updatedMonitor,
        run: completedRun,
        alertDelivery,
        alertDeliveries,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const durationMs = Math.max(1, Date.now() - jobStartedMs);
      const failedRun = failAuditRun(db, run.id, message, durationMs);

      if (run.monitorId && failedRun) {
        const existingMonitor = getMonitorById(db, run.monitorId);
        if (existingMonitor) {
          await evaluateMonitorRunOutcome({
            db,
            monitor: existingMonitor,
            run: failedRun,
            fetcher,
            allowLocalhost,
            dnsLookup,
            masterKey,
            retryDelaysMs,
            resendApiKey,
          });
        }
      }

      if (failedRun) {
        emitEvent(buildTerminalStreamEvent(failedRun));
      } else {
        emitEvent({
          runId: run.id,
          shareSlug: run.shareSlug,
          jobStatus: "failed",
          step: "failed",
          message,
          timestamp: new Date().toISOString(),
        });
      }

      rejectRunWaiters(run.id, new Error(message));
    }
  }

  function dispatchNextJob(): Promise<void> | null {
    if (stopping) {
      return null;
    }
    const claimed = claimNextQueuedAuditRun(db);
    if (!claimed) {
      return null;
    }

    const jobPromise = executeClaimedJob(claimed).finally(() => {
      inFlightJobs.delete(jobPromise);
      if (autoProcess && !stopping) {
        kickProcessing();
      }
    });

    inFlightJobs.add(jobPromise);
    return jobPromise;
  }

  function drainAvailableSlots(): void {
    while (!stopping && inFlightJobs.size < concurrency) {
      const launched = dispatchNextJob();
      if (!launched) {
        break;
      }
    }
  }

  function kickProcessing(): void {
    if (!autoProcess || stopping || drainScheduled) {
      return;
    }
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      drainAvailableSlots();
    });
  }

  return {
    async enqueueInstantAudit(
      input: EnqueueInstantAuditInput,
    ): Promise<EnqueueAuditResponse> {
      const run = createQueuedAuditRun(db, {
        url: input.url,
        ctaText: input.ctaText ?? null,
        expectedPrice: input.expectedPrice ?? null,
        expectedCheckoutHost: input.expectedCheckoutHost ?? null,
        triggerSource: "manual",
        monitorId: null,
        workspaceId: null,
        isPublic: true,
      });

      emitEvent({
        runId: run.id,
        shareSlug: run.shareSlug,
        jobStatus: "queued",
        step: "queued",
        message: "Audit queued for Playwright worker...",
        timestamp: run.createdAt,
      });

      kickProcessing();
      return buildEnqueueResponse(run);
    },

    async enqueueMonitorAudit(
      monitor: Monitor,
      triggerSource: TriggerSource,
    ): Promise<EnqueueAuditResponse> {
      const run = createQueuedAuditRun(db, {
        url: monitor.url,
        ctaText: monitor.ctaText,
        expectedPrice: monitor.expectedPrice,
        expectedCheckoutHost: monitor.expectedCheckoutHost,
        triggerSource,
        monitorId: monitor.id,
        workspaceId: monitor.workspaceId,
        isPublic: true,
      });

      emitEvent({
        runId: run.id,
        shareSlug: run.shareSlug,
        jobStatus: "queued",
        step: "queued",
        message: `Monitor "${monitor.name}" audit queued...`,
        timestamp: run.createdAt,
      });

      kickProcessing();
      return buildEnqueueResponse(run);
    },

    async processNextJob(): Promise<boolean> {
      const jobPromise = dispatchNextJob();
      if (!jobPromise) {
        return false;
      }
      await jobPromise;
      return true;
    },

    subscribe(runId: string, listener: AuditStreamListener): () => void {
      const history = eventHistory.get(runId);
      let terminalAlreadyEmitted = false;
      if (history && history.length > 0) {
        for (const ev of history) {
          listener(ev);
          if (ev.jobStatus === "completed" || ev.jobStatus === "failed") {
            terminalAlreadyEmitted = true;
          }
        }
      }

      if (terminalAlreadyEmitted) {
        return () => {};
      }

      let set = subscribers.get(runId);
      if (!set) {
        set = new Set();
        subscribers.set(runId, set);
      }
      set.add(listener);

      return () => {
        const currentSet = subscribers.get(runId);
        if (!currentSet) return;
        currentSet.delete(listener);
        if (currentSet.size === 0) {
          subscribers.delete(runId);
        }
      };
    },

    async waitForRun(
      runId: string,
      timeoutMs = maxJobTimeoutMs + 15_000,
    ): Promise<WaitForRunResult> {
      const existing = getAuditRunById(db, runId);
      if (!existing) {
        throw new Error(`Audit run ${runId} not found`);
      }

      if (existing.jobStatus === "completed") {
        const deliveries = listAlertDeliveriesByRunId(db, existing.id);
        return {
          monitor: existing.monitorId
            ? getMonitorById(db, existing.monitorId)
            : null,
          run: existing,
          alertDelivery: deliveries[0] ?? null,
          alertDeliveries: deliveries,
        };
      }

      if (existing.jobStatus === "failed") {
        throw new Error(existing.errorMessage ?? "Audit job failed");
      }

      return new Promise<WaitForRunResult>((resolve, reject) => {
        let timer: NodeJS.Timeout | null = null;
        let dbPoll: NodeJS.Timeout | null = null;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (dbPoll) {
            clearInterval(dbPoll);
            dbPoll = null;
          }
          const set = waiters.get(runId);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) {
              waiters.delete(runId);
            }
          }
        };

        const waiter: RunWaiter = {
          resolve: (val) => {
            cleanup();
            resolve(val);
          },
          reject: (err) => {
            cleanup();
            reject(err);
          },
        };

        let set = waiters.get(runId);
        if (!set) {
          set = new Set();
          waiters.set(runId, set);
        }
        set.add(waiter);

        timer = setTimeout(() => {
          waiter.reject(new Error(`Timed out waiting for audit run ${runId}`));
        }, timeoutMs);
        timer.unref();

        dbPoll = setInterval(() => {
          const latest = getAuditRunById(db, runId);
          if (!latest) {
            waiter.reject(new Error(`Audit run ${runId} not found`));
            return;
          }
          if (latest.jobStatus === "completed") {
            const deliveries = listAlertDeliveriesByRunId(db, latest.id);
            waiter.resolve({
              monitor: latest.monitorId
                ? getMonitorById(db, latest.monitorId)
                : null,
              run: latest,
              alertDelivery: deliveries[0] ?? null,
              alertDeliveries: deliveries,
            });
          } else if (latest.jobStatus === "failed") {
            waiter.reject(new Error(latest.errorMessage ?? "Audit job failed"));
          }
        }, 250);
        dbPoll.unref();
      });
    },

    start(): void {
      if (stopping || pollTimer) return;
      reapStaleAuditRuns(db, staleAfterMs);
      drainAvailableSlots();

      pollTimer = setInterval(() => {
        drainAvailableSlots();
      }, pollIntervalMs);
      if (!keepAlive) {
        pollTimer.unref();
      }

      const reapIntervalMs = Math.max(1000, Math.min(staleAfterMs, 15_000));
      reaperTimer = setInterval(() => {
        if (!stopping) {
          reapStaleAuditRuns(db, staleAfterMs);
        }
      }, reapIntervalMs);
      if (!keepAlive) {
        reaperTimer.unref();
      }
    },

    async stop(): Promise<void> {
      stopping = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (reaperTimer) {
        clearInterval(reaperTimer);
        reaperTimer = null;
      }

      if (inFlightJobs.size > 0) {
        await Promise.allSettled(Array.from(inFlightJobs));
      }

      for (const [runId, set] of Array.from(waiters.entries())) {
        for (const waiter of Array.from(set)) {
          waiter.reject(new Error("AuditQueue stopped"));
        }
        waiters.delete(runId);
      }
      subscribers.clear();
    },
  };
}
