import type {
  AlertChannelKind,
  AlertEventType,
  AlertStatus,
  AuditRun,
  Monitor,
} from "../../shared/types.ts";
import { signAlertWebhook } from "../crypto.ts";
import {
  redactSensitiveUrl,
  safeWebhookFetch,
  UrlValidationError,
  type DnsLookupFn,
  type FetchLike,
} from "../ssrf.ts";

export interface DispatchAlertInput {
  kind: AlertChannelKind;
  config: Record<string, unknown>;
  eventType: AlertEventType;
  monitor: Pick<
    Monitor,
    "id" | "name" | "url" | "status" | "lastScore"
  >;
  run?: AuditRun | null;
  channelName?: string;
}

export interface DispatchAlertOptions {
  fetcher?: FetchLike;
  allowLocalhost?: boolean;
  dnsLookup?: DnsLookupFn;
  retryDelaysMs?: number[];
  resendApiKey?: string;
  timeoutMs?: number;
}

export interface DispatchAlertResult {
  status: AlertStatus;
  httpStatus: number | null;
  attemptCount: number;
  payload: Record<string, unknown>;
}

const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];

const DISCORD_COLORS: Record<AlertEventType, number> = {
  "monitor.failed": 0xdc2626, // Red
  "monitor.recovered": 0x059669, // Emerald
  "channel.test": 0x0f766e, // Teal
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function escapeTelegramMarkdown(text: string): string {
  return text.replace(/([_*`[\]])/g, "\\$1");
}

function buildAlertCopy(input: DispatchAlertInput): {
  safeUrl: string;
  headerText: string;
  summaryLine: string;
  descriptionText: string;
  statusLabel: string;
  detailsText: string;
  failingChecks: Array<{ id: string; label: string; summary: string }>;
} {
  const { eventType, monitor, run, channelName } = input;
  const safeUrl = redactSensitiveUrl(run?.targetUrl ?? monitor.url);
  const score = run?.score ?? monitor.lastScore;
  const scoreStr = score !== null && score !== undefined ? `${score}/100` : "N/A";
  const failingChecks = (run?.checks ?? [])
    .filter((c) => c.status === "fail" || c.status === "warn")
    .map((c) => ({
      id: c.id,
      label: c.label,
      summary: c.summary,
    }));

  if (eventType === "monitor.recovered") {
    const headerText = `CheckoutGuard RECOVERED — ${monitor.name}`;
    const summaryLine = `[CheckoutGuard] RECOVERED (${scoreStr}) — ${monitor.name} (${safeUrl})`;
    const descriptionText = `${monitor.name} passed its Money-Path Audit (${scoreStr}) and the incident is now resolved.`;
    return {
      safeUrl,
      headerText,
      summaryLine,
      descriptionText,
      statusLabel: `RECOVERED (${scoreStr})`,
      detailsText: run?.shareSlug ? `Report: /report/${run.shareSlug}` : "",
      failingChecks,
    };
  }

  if (eventType === "channel.test") {
    const label = channelName || monitor.name || "Alert Channel";
    const headerText = `CheckoutGuard Test Alert — ${label}`;
    const summaryLine = `[CheckoutGuard] Test alert verified for ${label}`;
    const descriptionText = `This is a synthetic test alert from CheckoutGuard confirming your ${input.kind} channel is configured properly.`;
    return {
      safeUrl,
      headerText,
      summaryLine,
      descriptionText,
      statusLabel: "TEST OK",
      detailsText: "Event: channel.test",
      failingChecks,
    };
  }

  const headerText = `CheckoutGuard FAIL (${scoreStr}) — ${monitor.name}`;
  const summaryLine = `[CheckoutGuard] FAIL (${scoreStr}) — ${safeUrl}`;
  const failureLines = failingChecks
    .slice(0, 4)
    .map((c) => `• ${c.label}: ${c.summary}`)
    .join("\n");
  const descriptionText = failureLines
    ? `${monitor.name} failed Money-Path verification:\n${failureLines}`
    : `${monitor.name} failed Money-Path verification (${scoreStr}).`;
  const detailsText = failingChecks
    .slice(0, 3)
    .map((c) => `${c.label}: ${c.summary}`)
    .join(" | ");

  return {
    safeUrl,
    headerText,
    summaryLine,
    descriptionText,
    statusLabel: `FAIL (${scoreStr})`,
    detailsText,
    failingChecks,
  };
}

export function formatAlertPayload(
  input: DispatchAlertInput,
): Record<string, unknown> {
  const copy = buildAlertCopy(input);
  const { kind, config, eventType, monitor, run } = input;

  switch (kind) {
    case "slack": {
      return {
        text: copy.summaryLine,
        blocks: [
          {
            type: "header",
            text: {
              type: "plain_text",
              text: copy.headerText,
              emoji: true,
            },
          },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: copy.descriptionText,
            },
          },
          {
            type: "section",
            fields: [
              { type: "mrkdwn", text: `*Monitor:*\n${monitor.name}` },
              { type: "mrkdwn", text: `*Status:*\n${copy.statusLabel}` },
              { type: "mrkdwn", text: `*Target:*\n${copy.safeUrl}` },
              { type: "mrkdwn", text: `*Event:*\n${eventType}` },
            ],
          },
        ],
      };
    }

    case "discord": {
      return {
        content: copy.summaryLine,
        embeds: [
          {
            title: copy.headerText,
            description: copy.descriptionText,
            color: DISCORD_COLORS[eventType],
            fields: [
              { name: "Monitor", value: monitor.name, inline: true },
              { name: "Status", value: copy.statusLabel, inline: true },
              { name: "Target URL", value: copy.safeUrl, inline: false },
              ...(copy.detailsText
                ? [{ name: "Details", value: copy.detailsText, inline: false }]
                : []),
            ],
            timestamp: new Date().toISOString(),
          },
        ],
      };
    }

    case "telegram": {
      const chatId = String(config.chatId ?? "").trim();
      const lines = [
        `*${escapeTelegramMarkdown(copy.headerText)}*`,
        `Event: \`${eventType}\``,
        `Status: ${escapeTelegramMarkdown(copy.statusLabel)}`,
        `Target: ${escapeTelegramMarkdown(copy.safeUrl)}`,
      ];
      if (copy.detailsText) {
        lines.push(`Details: ${escapeTelegramMarkdown(copy.detailsText)}`);
      }
      return {
        chat_id: chatId,
        text: lines.join("\n"),
        parse_mode: "Markdown",
      };
    }

    case "email": {
      const from =
        (typeof config.from === "string" && config.from.trim()) ||
        process.env.CHECKOUTGUARD_EMAIL_FROM ||
        "CheckoutGuard <alerts@checkoutguard.local>";
      const to = String(config.to ?? config.email ?? "").trim();
      const textParts = [
        copy.summaryLine,
        "",
        copy.descriptionText,
        "",
        `Monitor: ${monitor.name}`,
        `Target URL: ${copy.safeUrl}`,
        `Event: ${eventType}`,
      ];
      if (run?.shareSlug) {
        textParts.push(`Report Slug: /report/${run.shareSlug}`);
      }
      return {
        from,
        to,
        subject: copy.headerText,
        text: textParts.join("\n"),
      };
    }

    case "webhook": {
      return {
        event: eventType,
        text: copy.summaryLine,
        monitorId: monitor.id,
        monitorName: monitor.name,
        runId: run?.id ?? null,
        shareSlug: run?.shareSlug ?? null,
        targetUrl: copy.safeUrl,
        status: run?.status ?? monitor.status,
        score: run?.score ?? monitor.lastScore,
        durationMs: run?.durationMs ?? null,
        failingChecks: copy.failingChecks,
        consoleErrorCount: run?.consoleErrors.length ?? 0,
        networkFailureCount: run?.networkFailures.length ?? 0,
        traceArtifact: run?.traceArtifact ?? null,
        createdAt: run?.createdAt ?? new Date().toISOString(),
      };
    }
  }
}

async function sendWithRetry(
  endpointUrl: string,
  buildRequestInit: (attempt: number) => RequestInit,
  payload: Record<string, unknown>,
  options: DispatchAlertOptions,
): Promise<DispatchAlertResult> {
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const maxAttempts = retryDelaysMs.length + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await safeWebhookFetch(
        endpointUrl,
        buildRequestInit(attempt),
        {
          allowLocalhost: options.allowLocalhost,
          dnsLookup: options.dnsLookup,
          fetcher: options.fetcher,
        },
      );

      if (response.ok) {
        return {
          status: "sent",
          httpStatus: response.status,
          attemptCount: attempt,
          payload,
        };
      }

      const isTransient = response.status >= 500 || response.status === 429;
      if (!isTransient || attempt >= maxAttempts) {
        return {
          status: "failed",
          httpStatus: response.status,
          attemptCount: attempt,
          payload,
        };
      }
    } catch (err) {
      if (err instanceof UrlValidationError || attempt >= maxAttempts) {
        return {
          status: "failed",
          httpStatus: null,
          attemptCount: attempt,
          payload,
        };
      }
    }

    const delayMs = retryDelaysMs[attempt - 1] ?? 0;
    await sleep(delayMs);
  }

  return {
    status: "failed",
    httpStatus: null,
    attemptCount: maxAttempts,
    payload,
  };
}

export async function dispatchChannelAlert(
  input: DispatchAlertInput,
  options: DispatchAlertOptions = {},
): Promise<DispatchAlertResult> {
  const payload = formatAlertPayload(input);
  const timeoutMs = Math.max(500, options.timeoutMs ?? 10_000);
  const rawBody = JSON.stringify(payload);

  switch (input.kind) {
    case "slack":
    case "discord": {
      const webhookUrl = String(
        input.config.webhookUrl ?? input.config.url ?? "",
      ).trim();
      return sendWithRetry(
        webhookUrl,
        () => ({
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "CheckoutGuard/1.0",
          },
          body: rawBody,
          signal: AbortSignal.timeout(timeoutMs),
        }),
        payload,
        options,
      );
    }

    case "telegram": {
      const botToken = String(input.config.botToken ?? "").trim();
      if (!botToken || !/^[a-zA-Z0-9:_-]+$/.test(botToken)) {
        return {
          status: "failed",
          httpStatus: null,
          attemptCount: 1,
          payload,
        };
      }
      const endpointUrl = `https://api.telegram.org/bot${botToken}/sendMessage`;
      return sendWithRetry(
        endpointUrl,
        () => ({
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "CheckoutGuard/1.0",
          },
          body: rawBody,
          signal: AbortSignal.timeout(timeoutMs),
        }),
        payload,
        options,
      );
    }

    case "email": {
      const resendApiKey = (
        options.resendApiKey ??
        process.env.RESEND_API_KEY ??
        ""
      ).trim();
      const hasCustomFetcher = typeof options.fetcher === "function";

      if (!resendApiKey && !hasCustomFetcher) {
        if (process.env.NODE_ENV !== "production") {
          return {
            status: "sent",
            httpStatus: 202,
            attemptCount: 1,
            payload,
          };
        }
        return {
          status: "failed",
          httpStatus: null,
          attemptCount: 1,
          payload,
        };
      }

      return sendWithRetry(
        "https://api.resend.com/emails",
        () => ({
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "CheckoutGuard/1.0",
            ...(resendApiKey ? { authorization: `Bearer ${resendApiKey}` } : {}),
          },
          body: rawBody,
          signal: AbortSignal.timeout(timeoutMs),
        }),
        payload,
        options,
      );
    }

    case "webhook": {
      const webhookUrl = String(
        input.config.url ?? input.config.webhookUrl ?? "",
      ).trim();
      const secret =
        typeof input.config.secret === "string" &&
        input.config.secret.trim().length > 0
          ? input.config.secret.trim()
          : null;

      return sendWithRetry(
        webhookUrl,
        () => {
          const signatureHeaders = secret
            ? signAlertWebhook(rawBody, secret).headers
            : {};
          return {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": "CheckoutGuard/1.0",
              ...signatureHeaders,
            },
            body: rawBody,
            signal: AbortSignal.timeout(timeoutMs),
          };
        },
        payload,
        options,
      );
    }
  }
}
