import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type {
  AuditRun,
  AuditStatus,
  AuditStreamEvent,
  AuditStreamStep,
  EnqueueAuditResponse,
  Monitor,
  MonitorRunsResponse,
  MonitorStatus,
  RunMonitorResponse,
} from "../shared/types.ts";

type RouteState =
  | { view: "audit" }
  | { view: "monitors" }
  | { view: "report"; slug: string };

function parseLocationRoute(pathname: string): RouteState {
  if (pathname === "/monitors" || pathname === "/monitors/") {
    return { view: "monitors" };
  }
  if (pathname.startsWith("/report/")) {
    const slug = decodeURIComponent(pathname.slice("/report/".length)).replace(
      /\/+$/,
      "",
    );
    if (slug) {
      return { view: "report", slug };
    }
  }
  return { view: "audit" };
}

function formatStatusLabel(status: MonitorStatus | AuditStatus): string {
  if (status === "pass") return "Verified";
  if (status === "warn") return "Warning";
  if (status === "fail") return "Broken";
  return "Pending";
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "Never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea fallback
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function AuditReportView({
  run,
  onOpenReport,
}: {
  run: AuditRun;
  onOpenReport?: (slug: string) => void;
}) {
  const [copiedSlug, setCopiedSlug] = useState(false);
  const shareUrl = `${window.location.origin}/report/${run.shareSlug}`;

  const handleCopyShareLink = async () => {
    const ok = await copyToClipboard(shareUrl);
    if (ok) {
      setCopiedSlug(true);
      setTimeout(() => setCopiedSlug(false), 2000);
    }
  };

  return (
    <div className="report-stack">
      <section className="card">
        <div className="report-summary">
          <div className="report-meta">
            <div className="report-badges-row">
              <span className={`status-pill ${run.status}`}>
                {formatStatusLabel(run.status)}
              </span>
              <span className="status-pill pending">
                {run.triggerSource}
              </span>
            </div>
            <div className="mono-url">{run.targetUrl}</div>
            <div className="meta-sub">
              <span>Duration: {run.durationMs} ms</span>
              <span>Audited: {formatDateTime(run.createdAt)}</span>
              <span>Slug: {run.shareSlug}</span>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            <div className={`score-pill ${run.status}`}>{run.score}/100</div>
            <div className="report-actions">
              {run.status === "fail" && run.traceArtifact ? (
                <a
                  href={`/api/artifacts/${encodeURIComponent(run.traceArtifact)}`}
                  download={run.traceArtifact}
                  className="btn btn-demo-fail btn-sm"
                >
                  Download Failure Trace (.zip)
                </a>
              ) : null}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleCopyShareLink}
              >
                {copiedSlug ? "Copied Report Link" : "Copy Shareable Report Link"}
              </button>
              {onOpenReport ? (
                <a
                  href={`/report/${run.shareSlug}`}
                  className="btn btn-secondary btn-sm"
                  onClick={(e) => {
                    e.preventDefault();
                    onOpenReport(run.shareSlug);
                  }}
                >
                  Open Report Page
                </a>
              ) : null}
            </div>
          </div>
        </div>
        {run.errorMessage ? (
          <div className="alert-banner" style={{ marginTop: "12px" }}>
            {run.errorMessage}
          </div>
        ) : null}
      </section>

      <section className="card">
        <h2 className="section-title">Money-Path Checks</h2>
        <div className="checks-grid">
          {run.checks.map((check) => (
            <article key={check.id} className={`check-card ${check.status}`}>
              <div className="check-card-head">
                <span className="check-label">{check.label}</span>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span className="check-pts">
                    {check.score}/{check.weight} pts
                  </span>
                  <span className={`status-pill ${check.status}`}>
                    {formatStatusLabel(check.status)}
                  </span>
                </div>
              </div>
              <div className="check-summary">{check.summary}</div>
              {check.details ? (
                <div className="check-details">{check.details}</div>
              ) : null}
            </article>
          ))}
        </div>
      </section>

      <section className="diagnostics-grid">
        <div className="card" style={{ marginTop: 0 }}>
          <h2 className="section-title">
            Console &amp; Page Errors ({run.consoleErrors.length})
          </h2>
          {run.consoleErrors.length === 0 ? (
            <div className="empty-ok">0 console errors or uncaught exceptions.</div>
          ) : (
            <div className="diag-list">
              {run.consoleErrors.map((err, idx) => (
                <div key={`${err.viewport}-${idx}`} className="diag-item">
                  <span className="diag-tag">{err.viewport}</span>
                  <span className="diag-tag">{err.source}</span>
                  {err.message}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card" style={{ marginTop: 0 }}>
          <h2 className="section-title">
            Network Failures ({run.networkFailures.length})
          </h2>
          {run.networkFailures.length === 0 ? (
            <div className="empty-ok">0 failed requests or HTTP &ge; 400 errors.</div>
          ) : (
            <div className="diag-list">
              {run.networkFailures.map((failure, idx) => (
                <div key={`${failure.viewport}-${idx}`} className="diag-item">
                  <span className="diag-tag">{failure.viewport}</span>
                  <span className="diag-tag">
                    {failure.status !== null ? `HTTP ${failure.status}` : "FAILED"}
                  </span>
                  <div>{failure.method} {failure.url}</div>
                  <div style={{ opacity: 0.85, marginTop: "3px" }}>
                    {failure.errorText}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {(run.desktopScreenshot || run.mobileScreenshot) ? (
        <section className="card">
          <h2 className="section-title">Viewport Screenshots</h2>
          <div className="screenshots-grid">
            {run.desktopScreenshot ? (
              <div className="shot-frame">
                <div className="shot-head">
                  <span>Desktop Viewport (1280&times;800)</span>
                  <a
                    href={`/api/artifacts/${run.desktopScreenshot}`}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-secondary btn-sm"
                  >
                    Full PNG
                  </a>
                </div>
                <img
                  className="shot-img"
                  src={`/api/artifacts/${run.desktopScreenshot}`}
                  alt="Desktop viewport capture"
                />
              </div>
            ) : null}

            {run.mobileScreenshot ? (
              <div className="shot-frame">
                <div className="shot-head">
                  <span>Mobile Viewport (390&times;844)</span>
                  <a
                    href={`/api/artifacts/${run.mobileScreenshot}`}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-secondary btn-sm"
                  >
                    Full PNG
                  </a>
                </div>
                <img
                  className="shot-img"
                  src={`/api/artifacts/${run.mobileScreenshot}`}
                  alt="Mobile viewport capture"
                />
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}

const AUDIT_PROGRESS_STAGES = [
  { key: "queued", label: "Queued" },
  { key: "desktop", label: "Desktop Audit" },
  { key: "mobile", label: "Mobile Audit" },
  { key: "handshake", label: "Checkout Handshake" },
  { key: "done", label: "Done" },
] as const;

function getProgressStageIndex(step: AuditStreamStep): number {
  switch (step) {
    case "queued":
      return 0;
    case "desktop_started":
    case "desktop_captured":
      return 1;
    case "mobile_started":
    case "mobile_captured":
      return 2;
    case "handshake_complete":
      return 3;
    case "completed":
    case "failed":
      return 4;
  }
}

function InstantAuditPage({
  onOpenReport,
}: {
  onOpenReport: (slug: string) => void;
}) {
  const [url, setUrl] = useState("");
  const [ctaText, setCtaText] = useState("");
  const [expectedPrice, setExpectedPrice] = useState("");
  const [expectedCheckoutHost, setExpectedCheckoutHost] = useState("");
  const [isRunning, setIsRunning] = useState(false);
  const [streamStep, setStreamStep] = useState<AuditStreamStep>("queued");
  const [streamMessage, setStreamMessage] = useState<string>(
    "Queued for Playwright worker...",
  );
  const [error, setError] = useState<string | null>(null);
  const [auditRun, setAuditRun] = useState<AuditRun | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const cleanupStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => cleanupStream, [cleanupStream]);

  const fetchFinishedRun = useCallback(async (runId: string): Promise<AuditRun> => {
    const res = await fetch(`/api/audits/${encodeURIComponent(runId)}`);
    const data = (await res.json()) as AuditRun & { error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `Failed to load audit result (${res.status})`);
    }
    return data;
  }, []);

  const startPollingFallback = useCallback(
    (runId: string) => {
      cleanupStream();
      const startedAt = Date.now();

      const pollOnce = async () => {
        try {
          const run = await fetchFinishedRun(runId);
          if (run.jobStatus === "running") {
            setStreamStep((prev) =>
              prev === "queued" ? "desktop_started" : prev,
            );
            setStreamMessage("Running Playwright Money-Path Audit...");
          } else if (run.jobStatus === "completed") {
            cleanupStream();
            setStreamStep("completed");
            setStreamMessage("Audit complete.");
            setAuditRun(run);
            setIsRunning(false);
          } else if (run.jobStatus === "failed") {
            cleanupStream();
            setStreamStep("failed");
            setError(run.errorMessage ?? "Audit job failed");
            setIsRunning(false);
          } else if (Date.now() - startedAt > 60_000) {
            cleanupStream();
            setError("Timed out waiting for audit job completion");
            setIsRunning(false);
          }
        } catch (err) {
          cleanupStream();
          setError(
            err instanceof Error ? err.message : "Failed to poll audit status",
          );
          setIsRunning(false);
        }
      };

      void pollOnce();
      pollTimerRef.current = window.setInterval(() => {
        void pollOnce();
      }, 350);
    },
    [cleanupStream, fetchFinishedRun],
  );

  const executeAudit = useCallback(
    async (payload: {
      url: string;
      ctaText?: string;
      expectedPrice?: string;
      expectedCheckoutHost?: string;
    }) => {
      cleanupStream();
      setError(null);
      setAuditRun(null);
      setIsRunning(true);
      setStreamStep("queued");
      setStreamMessage("Submitting audit to Playwright queue...");

      try {
        const res = await fetch("/api/audits", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await res.json()) as EnqueueAuditResponse & {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? `Audit request failed (${res.status})`);
        }

        const runId = data.id;
        setStreamStep("queued");
        setStreamMessage("Audit queued. Connecting to live stream...");

        if (typeof EventSource === "undefined") {
          startPollingFallback(runId);
          return;
        }

        const es = new EventSource(data.streamUrl);
        eventSourceRef.current = es;
        let finished = false;

        es.onmessage = (msg) => {
          let ev: AuditStreamEvent;
          try {
            ev = JSON.parse(msg.data) as AuditStreamEvent;
          } catch {
            return;
          }

          setStreamStep(ev.step);
          setStreamMessage(ev.message);

          if (ev.step === "completed" || ev.step === "failed") {
            finished = true;
            cleanupStream();
            void (async () => {
              try {
                const finalRun = await fetchFinishedRun(runId);
                if (ev.step === "failed" || finalRun.jobStatus === "failed") {
                  setError(finalRun.errorMessage ?? ev.message ?? "Audit failed");
                } else {
                  setAuditRun(finalRun);
                }
              } catch (err) {
                setError(
                  err instanceof Error
                    ? err.message
                    : "Failed to load completed audit",
                );
              } finally {
                setIsRunning(false);
              }
            })();
          }
        };

        es.onerror = () => {
          if (finished) return;
          startPollingFallback(runId);
        };
      } catch (err) {
        cleanupStream();
        setError(err instanceof Error ? err.message : "Failed to run audit");
        setIsRunning(false);
      }
    },
    [cleanupStream, fetchFinishedRun, startPollingFallback],
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void executeAudit({
      url,
      ctaText: ctaText || undefined,
      expectedPrice: expectedPrice || undefined,
      expectedCheckoutHost: expectedCheckoutHost || undefined,
    });
  };

  const handleDemoAudit = (kind: "healthy" | "broken") => {
    const demoUrl =
      kind === "healthy"
        ? `${window.location.origin}/demo/healthy-saas`
        : `${window.location.origin}/demo/broken-saas`;
    setUrl(demoUrl);
    setCtaText("Start Pro Checkout");
    setExpectedPrice("$19/mo");
    setExpectedCheckoutHost("");
    void executeAudit({
      url: demoUrl,
      ctaText: "Start Pro Checkout",
      expectedPrice: "$19/mo",
    });
  };

  return (
    <div>
      <header className="page-header">
        <h1>Instant Money-Path Audit</h1>
        <p>
          Verify pricing visibility, console &amp; network health, mobile CTA
          clickability, and live checkout handoffs in real Chromium.
        </p>
      </header>

      <section className="card">
        <form className="audit-form" onSubmit={handleSubmit}>
          <div className="primary-input-row">
            <input
              type="url"
              className="input input-lg"
              placeholder="https://your-saas.com/pricing"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              required
              aria-label="Target URL"
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isRunning}
            >
              {isRunning ? "Auditing..." : "Run Money-Path Audit"}
            </button>
          </div>

          <div className="optional-grid">
            <div className="field-group">
              <label htmlFor="audit-cta">CTA Text (optional)</label>
              <input
                id="audit-cta"
                type="text"
                className="input"
                placeholder="Start Pro Checkout"
                value={ctaText}
                onChange={(e) => setCtaText(e.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="audit-price">Expected Price (optional)</label>
              <input
                id="audit-price"
                type="text"
                className="input"
                placeholder="$19/mo"
                value={expectedPrice}
                onChange={(e) => setExpectedPrice(e.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="audit-host">Expected Checkout Host (optional)</label>
              <input
                id="audit-host"
                type="text"
                className="input"
                placeholder="checkout.stripe.com"
                value={expectedCheckoutHost}
                onChange={(e) => setExpectedCheckoutHost(e.target.value)}
              />
            </div>
          </div>

          <div className="demo-bar">
            <span className="demo-bar-label">
              Built-in Playwright sandbox targets:
            </span>
            <div className="demo-actions">
              <button
                type="button"
                className="btn btn-demo-pass btn-sm"
                disabled={isRunning}
                onClick={() => handleDemoAudit("healthy")}
              >
                Audit Healthy Demo
              </button>
              <button
                type="button"
                className="btn btn-demo-fail btn-sm"
                disabled={isRunning}
                onClick={() => handleDemoAudit("broken")}
              >
                Audit Broken Demo
              </button>
            </div>
          </div>
        </form>
      </section>

      {error ? <div className="alert-banner">{error}</div> : null}

      {isRunning ? (
        <div className="card loading-card progress-card" role="status" aria-live="polite">
          <div className="progress-head">
            <div className="spinner" />
            <div>
              <strong>Running Playwright Money-Path Audit...</strong>
              <div style={{ fontSize: "13px", color: "var(--ink-secondary)" }}>
                {streamMessage}
              </div>
            </div>
          </div>

          <ol className="step-progress" aria-label="Audit progress">
            {AUDIT_PROGRESS_STAGES.map((stage, idx) => {
              const activeIdx = getProgressStageIndex(streamStep);
              const isCompleted = idx < activeIdx || streamStep === "completed";
              const isActive = idx === activeIdx && streamStep !== "completed";
              const isFailed = streamStep === "failed" && idx === activeIdx;
              const stateClass = isFailed
                ? "failed"
                : isCompleted
                  ? "done"
                  : isActive
                    ? "active"
                    : "upcoming";
              return (
                <li key={stage.key} className={`step-node ${stateClass}`}>
                  <span className="step-dot" aria-hidden="true">
                    {isCompleted ? "✓" : idx + 1}
                  </span>
                  <span className="step-label">{stage.label}</span>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}

      {!isRunning && auditRun ? (
        <AuditReportView run={auditRun} onOpenReport={onOpenReport} />
      ) : null}
    </div>
  );
}

function MonitorsPage({
  onOpenReport,
}: {
  onOpenReport: (slug: string) => void;
}) {
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [ctaText, setCtaText] = useState("");
  const [expectedPrice, setExpectedPrice] = useState("");
  const [expectedCheckoutHost, setExpectedCheckoutHost] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState("15");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [creating, setCreating] = useState(false);

  const [runningId, setRunningId] = useState<string | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<
    Record<string, MonitorRunsResponse>
  >({});
  const [snippetOpenId, setSnippetOpenId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadMonitors = useCallback(async () => {
    try {
      const res = await fetch("/api/monitors");
      const data = (await res.json()) as { monitors?: Monitor[]; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to load monitors");
      }
      setMonitors(data.monitors ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load monitors");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMonitors();
  }, [loadMonitors]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await fetch("/api/monitors", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          url,
          ctaText: ctaText || undefined,
          expectedPrice: expectedPrice || undefined,
          expectedCheckoutHost: expectedCheckoutHost || undefined,
          intervalMinutes: Number(intervalMinutes) || 15,
          webhookUrl: webhookUrl || undefined,
        }),
      });
      const data = (await res.json()) as Monitor & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to create monitor");
      }
      setMonitors((prev) => [data, ...prev]);
      setName("");
      setUrl("");
      setCtaText("");
      setExpectedPrice("");
      setExpectedCheckoutHost("");
      setWebhookUrl("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create monitor");
    } finally {
      setCreating(false);
    }
  };

  const handleRunNow = async (monitorId: string) => {
    setError(null);
    setRunningId(monitorId);
    try {
      const res = await fetch(`/api/monitors/${monitorId}/run`, {
        method: "POST",
      });
      const data = (await res.json()) as RunMonitorResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? "Monitor run failed");
      }
      setMonitors((prev) =>
        prev.map((m) => (m.id === monitorId ? data.monitor : m)),
      );

      const historyRes = await fetch(`/api/monitors/${monitorId}/runs`);
      if (historyRes.ok) {
        const historyData = (await historyRes.json()) as MonitorRunsResponse;
        setExpandedHistory((prev) => ({ ...prev, [monitorId]: historyData }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Monitor run failed");
    } finally {
      setRunningId(null);
    }
  };

  const handleToggleHistory = async (monitorId: string) => {
    if (expandedHistory[monitorId]) {
      setExpandedHistory((prev) => {
        const next = { ...prev };
        delete next[monitorId];
        return next;
      });
      return;
    }

    try {
      const res = await fetch(`/api/monitors/${monitorId}/runs`);
      const data = (await res.json()) as MonitorRunsResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to fetch run history");
      }
      setExpandedHistory((prev) => ({ ...prev, [monitorId]: data }));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to fetch run history",
      );
    }
  };

  const handleDelete = async (monitorId: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/monitors/${monitorId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error("Failed to delete monitor");
      }
      setMonitors((prev) => prev.filter((m) => m.id !== monitorId));
      setExpandedHistory((prev) => {
        const next = { ...prev };
        delete next[monitorId];
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete monitor");
    }
  };

  const fillDemo = (kind: "healthy" | "broken") => {
    if (kind === "healthy") {
      setName("Demo Healthy SaaS");
      setUrl(`${window.location.origin}/demo/healthy-saas`);
    } else {
      setName("Demo Broken SaaS");
      setUrl(`${window.location.origin}/demo/broken-saas`);
    }
    setCtaText("Start Pro Checkout");
    setExpectedPrice("$19/mo");
  };

  return (
    <div>
      <header className="page-header">
        <h1>Revenue-Path Monitors</h1>
        <p>
          Configure persistent checkout monitors, trigger on-demand checks,
          inspect webhook alert deliveries, and embed live SVG status badges.
        </p>
      </header>

      <section className="card">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            marginBottom: "12px",
          }}
        >
          <h2 className="section-title" style={{ margin: 0 }}>
            New Monitor
          </h2>
          <div className="demo-actions">
            <button
              type="button"
              className="btn btn-demo-pass btn-sm"
              onClick={() => fillDemo("healthy")}
            >
              Prefill Healthy Demo
            </button>
            <button
              type="button"
              className="btn btn-demo-fail btn-sm"
              onClick={() => fillDemo("broken")}
            >
              Prefill Broken Demo
            </button>
          </div>
        </div>

        <form className="audit-form" onSubmit={handleCreate}>
          <div className="form-grid">
            <div className="field-group">
              <label htmlFor="mon-name">Monitor Name</label>
              <input
                id="mon-name"
                type="text"
                className="input"
                placeholder="Acme Pro Pricing"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div className="field-group">
              <label htmlFor="mon-url">Target Pricing / Product URL</label>
              <input
                id="mon-url"
                type="url"
                className="input"
                placeholder="https://acme.dev/pricing"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
            </div>
            <div className="field-group">
              <label htmlFor="mon-cta">CTA Text (optional)</label>
              <input
                id="mon-cta"
                type="text"
                className="input"
                placeholder="Start Pro Checkout"
                value={ctaText}
                onChange={(e) => setCtaText(e.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="mon-price">Expected Price (optional)</label>
              <input
                id="mon-price"
                type="text"
                className="input"
                placeholder="$19/mo"
                value={expectedPrice}
                onChange={(e) => setExpectedPrice(e.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="mon-interval">Interval (minutes)</label>
              <input
                id="mon-interval"
                type="number"
                min={1}
                max={10080}
                className="input"
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(e.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="mon-webhook">
                Failure Webhook URL (Slack / Discord / JSON)
              </label>
              <input
                id="mon-webhook"
                type="url"
                className="input"
                placeholder="https://hooks.slack.com/services/..."
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
              />
            </div>
          </div>

          <div className="field-group" style={{ maxWidth: "360px" }}>
            <label htmlFor="mon-host">Expected Checkout Host (optional)</label>
            <input
              id="mon-host"
              type="text"
              className="input"
              placeholder="checkout.stripe.com"
              value={expectedCheckoutHost}
              onChange={(e) => setExpectedCheckoutHost(e.target.value)}
            />
          </div>

          <div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creating}
            >
              {creating ? "Creating..." : "Create Monitor"}
            </button>
          </div>
        </form>
      </section>

      {error ? <div className="alert-banner">{error}</div> : null}

      <div className="monitor-list">
        {loading ? (
          <div className="card loading-card">
            <div className="spinner" />
            <span>Loading monitors...</span>
          </div>
        ) : monitors.length === 0 ? (
          <div className="card" style={{ color: "var(--ink-secondary)", fontSize: "14px" }}>
            No monitors configured yet. Create one above to track a checkout path and generate a live SVG status badge.
          </div>
        ) : (
          monitors.map((monitor) => {
            const history = expandedHistory[monitor.id];
            const badgeUrl = `${window.location.origin}/api/badge/${monitor.id}.svg`;
            const markdownSnippet = `[![CheckoutGuard](${badgeUrl})](${window.location.origin}/monitors)`;
            const htmlSnippet = `<img src="${badgeUrl}" alt="CheckoutGuard status for ${monitor.name}" />`;

            return (
              <article key={monitor.id} className="card">
                <div className="monitor-card-top">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="monitor-title-row">
                      <span className="monitor-name">{monitor.name}</span>
                      <span className={`status-pill ${monitor.status}`}>
                        {formatStatusLabel(monitor.status)}
                        {monitor.lastScore !== null ? ` (${monitor.lastScore}/100)` : ""}
                      </span>
                      <img
                        src={`/api/badge/${monitor.id}.svg?t=${encodeURIComponent(
                          monitor.lastRunAt ?? monitor.createdAt,
                        )}`}
                        alt={`${monitor.name} status badge`}
                        height={22}
                      />
                    </div>
                    <div className="mono-url">{monitor.url}</div>
                    <div className="meta-sub">
                      <span>Interval: every {monitor.intervalMinutes}m</span>
                      <span>Last run: {formatDateTime(monitor.lastRunAt)}</span>
                      {monitor.webhookUrl ? (
                        <span>Webhook configured</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="monitor-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={runningId === monitor.id}
                      onClick={() => void handleRunNow(monitor.id)}
                    >
                      {runningId === monitor.id ? "Running..." : "Run Now"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setSnippetOpenId((cur) =>
                          cur === monitor.id ? null : monitor.id,
                        )
                      }
                    >
                      Badge Snippet
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleToggleHistory(monitor.id)}
                    >
                      {history ? "Hide History" : "History"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => void handleDelete(monitor.id)}
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {snippetOpenId === monitor.id ? (
                  <div className="snippet-box">
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <strong style={{ fontSize: "12px" }}>
                        Embeddable SVG Badge Snippets
                      </strong>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={async () => {
                          const ok = await copyToClipboard(markdownSnippet);
                          if (ok) {
                            setCopiedId(monitor.id);
                            setTimeout(() => setCopiedId(null), 2000);
                          }
                        }}
                      >
                        {copiedId === monitor.id
                          ? "Copied Markdown!"
                          : "Copy Markdown"}
                      </button>
                    </div>
                    <div className="snippet-code">{markdownSnippet}</div>
                    <div className="snippet-code">{htmlSnippet}</div>
                  </div>
                ) : null}

                {history ? (
                  <div className="history-panel">
                    <div>
                      <h3 className="section-title">
                        Recent Runs ({history.runs.length})
                      </h3>
                      {history.runs.length === 0 ? (
                        <div style={{ fontSize: "13px", color: "var(--ink-muted)" }}>
                          No audit runs yet. Click &ldquo;Run Now&rdquo; to execute the first check.
                        </div>
                      ) : (
                        <div className="diag-list">
                          {history.runs.map((run) => (
                            <div key={run.id} className="history-row">
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <span className={`status-pill ${run.status}`}>
                                  {formatStatusLabel(run.status)}
                                </span>
                                <strong style={{ fontFamily: "var(--mono)" }}>
                                  {run.score}/100
                                </strong>
                                <span style={{ color: "var(--ink-muted)" }}>
                                  {run.durationMs} ms · {formatDateTime(run.createdAt)}
                                </span>
                              </div>
                              <a
                                href={`/report/${run.shareSlug}`}
                                className="btn btn-secondary btn-sm"
                                onClick={(e) => {
                                  e.preventDefault();
                                  onOpenReport(run.shareSlug);
                                }}
                              >
                                View Report
                              </a>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div>
                      <h3 className="section-title">
                        Webhook Alert Deliveries ({history.alertDeliveries.length})
                      </h3>
                      {history.alertDeliveries.length === 0 ? (
                        <div style={{ fontSize: "13px", color: "var(--ink-muted)" }}>
                          No webhook alerts triggered for this monitor.
                        </div>
                      ) : (
                        <div className="diag-list">
                          {history.alertDeliveries.map((delivery) => (
                            <div key={delivery.id} className="history-row">
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <span
                                  className={`status-pill ${
                                    delivery.status === "sent" ? "pass" : "fail"
                                  }`}
                                >
                                  {delivery.status}
                                  {delivery.httpStatus !== null
                                    ? ` (${delivery.httpStatus})`
                                    : ""}
                                </span>
                                <span className="mono-url" style={{ fontSize: "12px" }}>
                                  {delivery.webhookUrl}
                                </span>
                              </div>
                              <span style={{ color: "var(--ink-muted)" }}>
                                {formatDateTime(delivery.createdAt)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}

function ShareableReportPage({
  slug,
  onBack,
  onOpenReport,
}: {
  slug: string;
  onBack: () => void;
  onOpenReport: (nextSlug: string) => void;
}) {
  const [run, setRun] = useState<AuditRun | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetch(`/api/reports/${encodeURIComponent(slug)}`)
      .then(async (res) => {
        const data = (await res.json()) as AuditRun & { error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? "Report not found");
        }
        if (!cancelled) {
          setRun(data);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load report");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [slug]);

  return (
    <div>
      <div style={{ marginBottom: "16px" }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
          &larr; Back to Instant Audit
        </button>
      </div>

      <header className="page-header">
        <h1>Shareable Audit Report</h1>
        <p>
          Permanent snapshot for slug{" "}
          <code style={{ fontFamily: "var(--mono)" }}>{slug}</code>
        </p>
      </header>

      {loading ? (
        <div className="card loading-card">
          <div className="spinner" />
          <span>Loading audit report...</span>
        </div>
      ) : null}

      {error ? <div className="alert-banner">{error}</div> : null}

      {!loading && !error && run ? (
        <AuditReportView run={run} onOpenReport={onOpenReport} />
      ) : null}
    </div>
  );
}

export function App() {
  const [route, setRoute] = useState<RouteState>(() =>
    parseLocationRoute(window.location.pathname),
  );

  const navigate = useCallback((pathname: string) => {
    if (window.location.pathname !== pathname) {
      window.history.pushState({}, "", pathname);
    }
    setRoute(parseLocationRoute(pathname));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setRoute(parseLocationRoute(window.location.pathname));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  return (
    <div className="app-shell">
      <nav className="topbar" aria-label="Primary Navigation">
        <div className="topbar-inner">
          <button
            type="button"
            className="brand-link"
            onClick={() => navigate("/")}
          >
            <span className="brand-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm-1 14l-3.5-3.5 1.41-1.41L11 13.17l4.59-4.59L17 10l-6 6z" />
              </svg>
            </span>
            <span>
              <span className="brand-title">CheckoutGuard</span>
              <span className="brand-sub">Synthetic Revenue-Path Monitor</span>
            </span>
          </button>

          <div className="nav-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={route.view === "audit"}
              className={`nav-tab ${route.view === "audit" ? "active" : ""}`}
              onClick={() => navigate("/")}
            >
              Instant Audit
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={route.view === "monitors"}
              className={`nav-tab ${route.view === "monitors" ? "active" : ""}`}
              onClick={() => navigate("/monitors")}
            >
              Monitors
            </button>
          </div>
        </div>
      </nav>

      <main className="main-container">
        {route.view === "audit" ? (
          <InstantAuditPage
            onOpenReport={(slug) => navigate(`/report/${slug}`)}
          />
        ) : null}
        {route.view === "monitors" ? (
          <MonitorsPage
            onOpenReport={(slug) => navigate(`/report/${slug}`)}
          />
        ) : null}
        {route.view === "report" ? (
          <ShareableReportPage
            slug={route.slug}
            onBack={() => navigate("/")}
            onOpenReport={(slug) => navigate(`/report/${slug}`)}
          />
        ) : null}
      </main>
    </div>
  );
}
