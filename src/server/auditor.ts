import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright";
import type {
  AlertStatus,
  AuditCheck,
  AuditRun,
  AuditStatus,
  AuditStreamStep,
  ConsoleErrorEntry,
  NetworkFailureEntry,
  TriggerSource,
} from "../shared/types.ts";
import type { BrowserPool } from "./browser-pool.ts";
import { generateShareSlug } from "./db.ts";
import {
  detectAntiBotChallenge,
  detectEmbeddedCheckout,
  type AntiBotChallengeDetectionResult,
} from "./probes/embedded-checkout.ts";
import {
  attachSsrfRouteInterceptor,
  isPrivateOrLoopbackIp,
  redactSensitiveUrl,
  resolveAndValidateUrl,
  safeWebhookFetch,
  UrlValidationError,
  validateTargetUrl,
  type DnsLookupFn,
  type FetchLike,
  type SafeWebhookFetchOptions,
  type ValidateUrlOptions,
} from "./ssrf.ts";
import type { ArtifactStorage } from "./storage.ts";

export {
  isPrivateOrLoopbackIp,
  redactSensitiveUrl,
  resolveAndValidateUrl,
  safeWebhookFetch,
  UrlValidationError,
  validateTargetUrl,
  type DnsLookupFn,
  type FetchLike,
  type SafeWebhookFetchOptions,
  type ValidateUrlOptions,
};

export interface RunAuditInput {
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
  triggerSource?: TriggerSource;
  monitorId?: string | null;
  workspaceId?: string | null;
  isPublic?: boolean;
}

export interface RunAuditOptions {
  artifactsDir: string;
  allowLocalhost?: boolean;
  timeoutMs?: number;
  runId?: string;
  shareSlug?: string;
  browserPool?: BrowserPool;
  storage?: ArtifactStorage;
  signal?: AbortSignal;
  onStep?: (step: AuditStreamStep, message: string) => void;
  dnsLookup?: DnsLookupFn;
}

export interface AlertSendResult {
  status: AlertStatus;
  httpStatus: number | null;
  payload: Record<string, unknown>;
}

const KNOWN_BILLING_HOSTS = [
  "checkout.stripe.com",
  "buy.stripe.com",
  "lemonsqueezy.com",
  "checkout.paddle.com",
  "api.razorpay.com",
  "checkout.dodopayments.com",
] as const;

const CHECK_WEIGHTS = {
  availability: 20,
  console_network: 20,
  cta_desktop: 15,
  cta_mobile: 15,
  pricing: 10,
  checkout_handshake: 20,
} as const;

export function computeAuditSummary(checks: AuditCheck[]): {
  score: number;
  status: AuditStatus;
} {
  let totalScore = 0;
  for (const check of checks) {
    totalScore += check.score;
  }
  const score = Math.max(0, Math.min(100, Math.round(totalScore)));

  const byId = new Map<string, AuditCheck>();
  for (const check of checks) {
    byId.set(check.id, check);
  }

  const hasCriticalFail =
    byId.get("availability")?.status === "fail" ||
    byId.get("cta_desktop")?.status === "fail" ||
    byId.get("cta_mobile")?.status === "fail" ||
    byId.get("checkout_handshake")?.status === "fail";

  const hasAnyFail = checks.some((c) => c.status === "fail");
  const hasAnyWarn = checks.some((c) => c.status === "warn");

  let status: AuditStatus = "pass";
  if (hasCriticalFail || score < 70) {
    status = "fail";
  } else if (hasAnyFail || hasAnyWarn || score < 90) {
    status = "warn";
  }

  return { score, status };
}

function makeCheck(
  id: keyof typeof CHECK_WEIGHTS,
  label: string,
  status: AuditStatus,
  summary: string,
  details?: string,
): AuditCheck {
  const weight = CHECK_WEIGHTS[id];
  const score =
    status === "pass" ? weight : status === "warn" ? Math.round(weight * 0.5) : 0;
  return {
    id,
    label,
    status,
    weight,
    score,
    summary,
    ...(details ? { details } : {}),
  };
}

function isIgnoredFavicon(url: string, status: number | null): boolean {
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/favicon.ico" && (status === 404 || status === null);
  } catch {
    return false;
  }
}

export function normalizeCheckoutHostInput(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return trimmed;
    }
  }
  return trimmed.split("/")[0] ?? trimmed;
}

export function matchesBillingDestination(
  destinationUrl: string,
  expectedCheckoutHost?: string | null,
): { matched: boolean; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(destinationUrl);
  } catch {
    return { matched: false, reason: "Invalid destination URL" };
  }

  const destHost = parsed.hostname.toLowerCase();
  const expectedHost = expectedCheckoutHost
    ? normalizeCheckoutHostInput(expectedCheckoutHost)
    : "";

  if (expectedHost) {
    const hostMatched =
      destHost === expectedHost || destHost.endsWith(`.${expectedHost}`);
    return hostMatched
      ? { matched: true, reason: `Matched expected checkout host ${expectedHost}` }
      : {
          matched: false,
          reason: `Navigated to ${destHost} instead of expected host ${expectedHost}`,
        };
  }

  if (parsed.pathname.startsWith("/demo/checkout")) {
    return { matched: true, reason: "Matched simulated checkout (/demo/checkout)" };
  }

  for (const known of KNOWN_BILLING_HOSTS) {
    if (destHost === known || destHost.endsWith(`.${known}`)) {
      return { matched: true, reason: `Matched known billing host ${known}` };
    }
  }

  return {
    matched: false,
    reason: `Landed on ${destHost}${parsed.pathname} (not in known billing host allowlist)`,
  };
}

interface CtaInspectionResult {
  found: boolean;
  visible: boolean;
  occluded: boolean;
  ctaLabel: string;
  ctaHref: string | null;
  occludedBy: string | null;
  rect: { x: number; y: number; width: number; height: number } | null;
  expectedPriceFound: boolean | null;
  detectedPrices: string[];
}

async function inspectViewportCtaAndPricing(
  page: Page,
  ctaText: string | null | undefined,
  expectedPrice: string | null | undefined,
): Promise<CtaInspectionResult> {
  return page.evaluate(
    ({
      ctaNeedle,
      priceNeedle,
    }: {
      ctaNeedle: string | null;
      priceNeedle: string | null;
    }) => {
      const describeElement = (el: Element | null): string => {
        if (!el) return "none";
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : "";
        const rawClass =
          typeof (el as HTMLElement).className === "string"
            ? (el as HTMLElement).className.trim()
            : "";
        const cls = rawClass
          ? `.${rawClass.split(/\s+/).slice(0, 2).join(".")}`
          : "";
        return `${tag}${id}${cls}`;
      };

      const readLabel = (el: Element): string => {
        const htmlEl = el as HTMLElement;
        const inputEl = el as HTMLInputElement;
        const raw =
          htmlEl.innerText ||
          el.textContent ||
          inputEl.value ||
          el.getAttribute("aria-label") ||
          "";
        return raw.trim().replace(/\s+/g, " ");
      };

      const isElementVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number.parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
      };

      const defaultRegex = /checkout|subscribe|buy|get started|upgrade|start/i;
      const candidates = Array.from(
        document.querySelectorAll(
          'a, button, [role="button"], input[type="submit"], input[type="button"]',
        ),
      );

      let matchedEl: Element | null = null;
      let matchedScore = -1;

      const normalizedNeedle = ctaNeedle ? ctaNeedle.trim().toLowerCase() : "";

      for (const el of candidates) {
        const label = readLabel(el);
        if (!label) continue;

        let matchScore = 0;
        if (normalizedNeedle) {
          const lowerLabel = label.toLowerCase();
          if (lowerLabel === normalizedNeedle) {
            matchScore = 100;
          } else if (lowerLabel.includes(normalizedNeedle)) {
            matchScore = 60;
          }
        } else if (defaultRegex.test(label)) {
          matchScore = 40;
          if (/checkout/i.test(label)) matchScore += 30;
          const href = el.getAttribute("href") ?? "";
          if (/checkout|subscribe|billing|plan/i.test(href)) matchScore += 20;
          if (label.length <= 40) matchScore += 10;
        }

        if (matchScore <= 0) continue;

        const visibleBonus = isElementVisible(el) ? 200 : 0;
        const total = visibleBonus + matchScore;
        if (total > matchedScore) {
          matchedScore = total;
          matchedEl = el;
        }
      }

      const bodyText = (document.body?.innerText ?? "").replace(/\s+/g, " ");
      const priceMatches = Array.from(
        new Set(
          bodyText.match(
            /(?:[$€£]\s?\d+(?:[.,]\d{1,2})?(?:\s*\/\s*(?:mo|month|yr|year))?)/gi,
          ) ?? [],
        ),
      ).slice(0, 6);

      const expectedPriceFound =
        priceNeedle && priceNeedle.trim()
          ? bodyText.toLowerCase().includes(priceNeedle.trim().toLowerCase())
          : null;

      if (!matchedEl) {
        return {
          found: false,
          visible: false,
          occluded: false,
          ctaLabel: "",
          ctaHref: null,
          occludedBy: null,
          rect: null,
          expectedPriceFound,
          detectedPrices: priceMatches,
        };
      }

      matchedEl.setAttribute("data-cg-target", "1");
      const visible = isElementVisible(matchedEl);
      if (!visible) {
        return {
          found: true,
          visible: false,
          occluded: false,
          ctaLabel: readLabel(matchedEl),
          ctaHref: matchedEl.getAttribute("href"),
          occludedBy: null,
          rect: null,
          expectedPriceFound,
          detectedPrices: priceMatches,
        };
      }

      matchedEl.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
      const rect = matchedEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const inViewport =
        cx >= 0 &&
        cx <= window.innerWidth &&
        cy >= 0 &&
        cy <= window.innerHeight;

      let occluded = !inViewport;
      let occludedBy: string | null = inViewport ? null : "outside-viewport";

      if (inViewport) {
        const hit = document.elementFromPoint(cx, cy);
        if (!hit || (hit !== matchedEl && !matchedEl.contains(hit))) {
          occluded = true;
          occludedBy = describeElement(hit);
        }
      }

      return {
        found: true,
        visible: true,
        occluded,
        ctaLabel: readLabel(matchedEl),
        ctaHref: matchedEl.getAttribute("href"),
        occludedBy,
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        expectedPriceFound,
        detectedPrices: priceMatches,
      };
    },
    {
      ctaNeedle: ctaText ?? null,
      priceNeedle: expectedPrice ?? null,
    },
  );
}

async function probeCheckoutClick(
  page: Page,
  expectedCheckoutHost: string | null | undefined,
): Promise<AuditCheck> {
  const initialUrl = page.url();
  const context = page.context();

  let navResponse: Response | null = null;
  let popupPage: Page | null = null;
  let popupStatus: number | null = null;

  const onMainResponse = (res: Response) => {
    try {
      const req = res.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        navResponse = res;
      }
    } catch {
      // Ignore detached request frames during navigation teardown
    }
  };

  const onPopupPage = (p: Page) => {
    popupPage = p;
    p.on("response", (res: Response) => {
      try {
        const req = res.request();
        if (
          req.isNavigationRequest() &&
          req.frame() === p.mainFrame() &&
          popupStatus === null
        ) {
          popupStatus = res.status();
        }
      } catch {
        // Ignore detached request frames
      }
    });
  };

  page.on("response", onMainResponse);
  context.on("page", onPopupPage);

  try {
    const targetLocator = page.locator('[data-cg-target="1"]').first();
    await targetLocator.click({ timeout: 4000 });

    const deadline = Date.now() + 3500;
    while (
      Date.now() < deadline &&
      !navResponse &&
      !popupPage &&
      page.url() === initialUrl
    ) {
      await page.waitForTimeout(80);
    }

    if (popupPage) {
      const opened: Page = popupPage;
      await opened
        .waitForLoadState("domcontentloaded", { timeout: 4000 })
        .catch(() => {});
      await opened.waitForTimeout(150);
      const destUrl = opened.url();
      const safeDestUrl = redactSensitiveUrl(destUrl);
      const destStatus = popupStatus ?? 200;

      if (destStatus >= 400) {
        return makeCheck(
          "checkout_handshake",
          "Checkout Handshake Probe",
          "fail",
          `Popup checkout returned HTTP ${destStatus}`,
          safeDestUrl,
        );
      }

      const hostMatch = matchesBillingDestination(destUrl, expectedCheckoutHost);
      return makeCheck(
        "checkout_handshake",
        "Checkout Handshake Probe",
        hostMatch.matched ? "pass" : "warn",
        hostMatch.matched
          ? `Checkout popup opened (${destStatus})`
          : `Popup opened (${destStatus}) on unverified host`,
        `${safeDestUrl} — ${hostMatch.reason}`,
      );
    }

    if (navResponse !== null || page.url() !== initialUrl) {
      await page
        .waitForLoadState("domcontentloaded", { timeout: 3500 })
        .catch(() => {});
      const destUrl = page.url();
      const safeDestUrl = redactSensitiveUrl(destUrl);
      const captured = navResponse as Response | null;
      const destStatus = captured ? captured.status() : 200;

      if (destStatus >= 400) {
        return makeCheck(
          "checkout_handshake",
          "Checkout Handshake Probe",
          "fail",
          `Checkout destination returned HTTP ${destStatus}`,
          safeDestUrl,
        );
      }

      const hostMatch = matchesBillingDestination(destUrl, expectedCheckoutHost);
      return makeCheck(
        "checkout_handshake",
        "Checkout Handshake Probe",
        hostMatch.matched ? "pass" : "warn",
        hostMatch.matched
          ? `Checkout handshake verified (HTTP ${destStatus})`
          : `Checkout loaded (HTTP ${destStatus}) on unverified destination`,
        `${safeDestUrl} — ${hostMatch.reason}`,
      );
    }

    const embeddedDeadline = Date.now() + 450;
    let embedded = await detectEmbeddedCheckout(page);
    while (!embedded.detected && Date.now() < embeddedDeadline) {
      await page.waitForTimeout(80);
      embedded = await detectEmbeddedCheckout(page);
    }

    if (embedded.detected) {
      return makeCheck(
        "checkout_handshake",
        "Checkout Handshake Probe",
        "pass",
        `Embedded checkout mounted (${embedded.provider})`,
        `Detected visible ${embedded.selector} on ${redactSensitiveUrl(page.url())}`,
      );
    }

    return makeCheck(
      "checkout_handshake",
      "Checkout Handshake Probe",
      "warn",
      "CTA clicked without full navigation or popup",
      `URL remained ${redactSensitiveUrl(page.url())} (embedded modal or disabled handler)`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return makeCheck(
      "checkout_handshake",
      "Checkout Handshake Probe",
      "fail",
      "Failed to click checkout CTA on desktop",
      message,
    );
  } finally {
    page.off("response", onMainResponse);
    context.off("page", onPopupPage);
  }
}

function getAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(typeof reason === "string" ? reason : "Audit aborted");
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(getAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(getAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function runMoneyPathAudit(
  input: RunAuditInput,
  options: RunAuditOptions,
): Promise<AuditRun> {
  const validatedUrl = await resolveAndValidateUrl(input.url, {
    allowLocalhost: options.allowLocalhost,
    dnsLookup: options.dnsLookup,
  });
  const targetUrl = validatedUrl.toString();
  const storedTargetUrl = redactSensitiveUrl(targetUrl);

  const hardTimeoutMs = Math.max(1000, options.timeoutMs ?? 20_000);
  const pageTimeoutMs = Math.min(hardTimeoutMs, 15_000);

  if (!options.storage) {
    fs.mkdirSync(options.artifactsDir, { recursive: true });
  }

  const runId = options.runId ?? crypto.randomUUID();
  const shareSlug = options.shareSlug ?? generateShareSlug();
  const desktopFilename = `desktop-${runId}.png`;
  const mobileFilename = `mobile-${runId}.png`;
  const traceFilename = `trace-${runId}.zip`;
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();

  const abortController = new AbortController();
  const hardTimer = setTimeout(() => {
    abortController.abort(new Error(`Audit timed out after ${hardTimeoutMs}ms`));
  }, hardTimeoutMs);
  hardTimer.unref();

  const onExternalAbort = () => {
    abortController.abort(
      options.signal?.reason ?? new Error("Audit aborted"),
    );
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const saveArtifact = async (
    filename: string,
    bytes: Uint8Array | Buffer,
  ): Promise<void> => {
    if (options.storage) {
      await options.storage.putArtifact(filename, bytes);
    } else {
      fs.mkdirSync(options.artifactsDir, { recursive: true });
      await fs.promises.writeFile(path.join(options.artifactsDir, filename), bytes);
    }
  };

  const executeWithBrowser = async (browser: Browser): Promise<AuditRun> => {
    const consoleErrors: ConsoleErrorEntry[] = [];
    const networkFailures: NetworkFailureEntry[] = [];
    const seenConsole = new Set<string>();
    const seenNetwork = new Set<string>();
    const ssrfBlockedReasons: string[] = [];

    const recordConsole = (entry: ConsoleErrorEntry) => {
      const key = `${entry.viewport}|${entry.source}|${entry.message}`;
      if (!seenConsole.has(key)) {
        seenConsole.add(key);
        consoleErrors.push(entry);
      }
    };

    const recordNetwork = (entry: NetworkFailureEntry) => {
      const safeEntry: NetworkFailureEntry = {
        ...entry,
        url: redactSensitiveUrl(entry.url),
      };
      const key = `${safeEntry.viewport}|${safeEntry.method}|${safeEntry.url}|${safeEntry.status ?? "err"}`;
      if (!seenNetwork.has(key)) {
        seenNetwork.add(key);
        networkFailures.push(safeEntry);
      }
    };

    const throwIfAborted = () => {
      if (abortController.signal.aborted) {
        throw getAbortError(abortController.signal);
      }
    };

    let activeContext: BrowserContext | null = null;
    const onRunAborted = () => {
      if (activeContext) {
        void activeContext.close().catch(() => {});
      }
    };
    abortController.signal.addEventListener("abort", onRunAborted, { once: true });

    let desktopScreenshot: string | null = null;
    let mobileScreenshot: string | null = null;
    let traceArtifact: string | null = null;
    let availabilityCheck: AuditCheck;
    let ctaDesktopCheck: AuditCheck;
    let ctaMobileCheck: AuditCheck;
    let pricingCheck: AuditCheck;
    let handshakeCheck: AuditCheck;

    const tempTracePath = path.join(
      os.tmpdir(),
      `cg-trace-${runId}-${crypto.randomBytes(4).toString("hex")}.zip`,
    );
    let capturedTempTrace = false;

    try {
      throwIfAborted();
      options.onStep?.(
        "desktop_started",
        "Loading desktop viewport (1280x800)...",
      );

      // 1. Desktop Audit (1280x800)
      const desktopContext = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      activeContext = desktopContext;

      await attachSsrfRouteInterceptor(desktopContext, {
        allowLocalhost: options.allowLocalhost,
        dnsLookup: options.dnsLookup,
        onBlocked: (blockedUrl, reason) => {
          const safeBlocked = redactSensitiveUrl(blockedUrl);
          ssrfBlockedReasons.push(`${safeBlocked}: ${reason}`);
          recordNetwork({
            viewport: "desktop",
            url: safeBlocked,
            method: "BLOCKED",
            resourceType: "ssrf",
            status: null,
            errorText: `SSRF blocked: ${reason}`,
          });
        },
      });

      let tracingStarted = false;
      try {
        await desktopContext.tracing.start({
          screenshots: true,
          snapshots: true,
        });
        tracingStarted = true;
      } catch {
        tracingStarted = false;
      }

      const desktopPage = await desktopContext.newPage();
      let captureDesktopNetwork = true;

      desktopPage.on("pageerror", (err) => {
        if (!captureDesktopNetwork) return;
        recordConsole({
          viewport: "desktop",
          source: "pageerror",
          message: err.message,
        });
      });

      desktopPage.on("console", (msg) => {
        if (!captureDesktopNetwork) return;
        if (msg.type() === "error") {
          recordConsole({
            viewport: "desktop",
            source: "console.error",
            message: msg.text(),
          });
        }
      });

      desktopPage.on("requestfailed", (req) => {
        if (!captureDesktopNetwork) return;
        if (isIgnoredFavicon(req.url(), null)) return;
        recordNetwork({
          viewport: "desktop",
          url: req.url(),
          method: req.method(),
          resourceType: req.resourceType(),
          status: null,
          errorText: req.failure()?.errorText ?? "Request failed",
        });
      });

      desktopPage.on("response", (res) => {
        if (!captureDesktopNetwork) return;
        if (res.status() < 400) return;
        if (isIgnoredFavicon(res.url(), res.status())) return;
        recordNetwork({
          viewport: "desktop",
          url: res.url(),
          method: res.request().method(),
          resourceType: res.request().resourceType(),
          status: res.status(),
          errorText: `HTTP ${res.status()}${res.statusText() ? ` ${res.statusText()}` : ""}`,
        });
      });

      let desktopMainStatus: number | null = null;
      let desktopReachable = false;
      let desktopInspection: CtaInspectionResult | null = null;
      let antiBotChallenge: AntiBotChallengeDetectionResult = {
        detected: false,
        provider: null,
        selector: null,
      };

      try {
        const mainRes = await desktopPage.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: pageTimeoutMs,
        });
        throwIfAborted();
        await desktopPage
          .waitForLoadState("networkidle", { timeout: 2500 })
          .catch(() => {});
        await desktopPage.waitForTimeout(350);
        throwIfAborted();

        desktopMainStatus = mainRes?.status() ?? null;
        desktopReachable =
          mainRes !== null &&
          desktopMainStatus !== null &&
          desktopMainStatus < 400;

        if (mainRes !== null) {
          antiBotChallenge = await detectAntiBotChallenge(desktopPage).catch(
            () => ({
              detected: false,
              provider: null,
              selector: null,
            }),
          );
        }

        const desktopShotBytes = await desktopPage.screenshot({
          fullPage: false,
        });
        await saveArtifact(desktopFilename, desktopShotBytes);
        desktopScreenshot = desktopFilename;

        if (desktopReachable) {
          desktopInspection = await inspectViewportCtaAndPricing(
            desktopPage,
            input.ctaText,
            input.expectedPrice,
          );
        }
      } catch (err) {
        throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        desktopReachable = false;
        const ssrfNote =
          ssrfBlockedReasons.length > 0
            ? `${msg} (${ssrfBlockedReasons[0]})`
            : msg;
        availabilityCheck = makeCheck(
          "availability",
          "Page Availability",
          "fail",
          ssrfBlockedReasons.length > 0
            ? "Blocked by SSRF network policy"
            : "Failed to load target URL",
          ssrfNote,
        );
      }

      if (desktopReachable) {
        if (antiBotChallenge.detected && desktopInspection?.found) {
          availabilityCheck = makeCheck(
            "availability",
            "Page Availability",
            "warn",
            `Target loaded (HTTP ${desktopMainStatus}) with anti-bot challenge (${antiBotChallenge.provider})`,
            `Blocked/gated by anti-bot challenge ${antiBotChallenge.selector} on ${storedTargetUrl}`,
          );
        } else if (antiBotChallenge.detected) {
          availabilityCheck = makeCheck(
            "availability",
            "Page Availability",
            "pass",
            `Target responded with HTTP ${desktopMainStatus} (anti-bot challenge active)`,
            `Blocked by anti-bot challenge: ${antiBotChallenge.provider} (${antiBotChallenge.selector})`,
          );
        } else {
          availabilityCheck = makeCheck(
            "availability",
            "Page Availability",
            "pass",
            `Target responded with HTTP ${desktopMainStatus}`,
            storedTargetUrl,
          );
        }
      } else if (!availabilityCheck!) {
        if (antiBotChallenge.detected) {
          availabilityCheck = makeCheck(
            "availability",
            "Page Availability",
            "warn",
            `HTTP ${desktopMainStatus ?? "ERR"} — blocked by anti-bot challenge (${antiBotChallenge.provider})`,
            `${storedTargetUrl} (${antiBotChallenge.selector})`,
          );
        } else {
          availabilityCheck = makeCheck(
            "availability",
            "Page Availability",
            "fail",
            desktopMainStatus !== null
              ? `Page returned HTTP ${desktopMainStatus}`
              : "No HTTP response received",
            storedTargetUrl,
          );
        }
      }

      options.onStep?.(
        "desktop_captured",
        "Captured desktop screenshot and CTA inspection.",
      );

      if (!desktopReachable || !desktopInspection) {
        if (antiBotChallenge.detected) {
          ctaDesktopCheck = makeCheck(
            "cta_desktop",
            "Desktop CTA Visibility",
            "warn",
            `Blocked by anti-bot challenge (${antiBotChallenge.provider})`,
            `Detected ${antiBotChallenge.selector} preventing CTA inspection`,
          );
          handshakeCheck = makeCheck(
            "checkout_handshake",
            "Checkout Handshake Probe",
            "warn",
            `Blocked by anti-bot challenge (${antiBotChallenge.provider})`,
            `Skipped checkout probe due to ${antiBotChallenge.selector}`,
          );
        } else {
          ctaDesktopCheck = makeCheck(
            "cta_desktop",
            "Desktop CTA Visibility",
            "fail",
            "Skipped because landing page was unavailable",
          );
          handshakeCheck = makeCheck(
            "checkout_handshake",
            "Checkout Handshake Probe",
            "fail",
            "Skipped because landing page was unavailable",
          );
        }
      } else if (!desktopInspection.found) {
        if (antiBotChallenge.detected) {
          ctaDesktopCheck = makeCheck(
            "cta_desktop",
            "Desktop CTA Visibility",
            "warn",
            `Blocked by anti-bot challenge (${antiBotChallenge.provider}) — CTA inaccessible`,
            `Detected ${antiBotChallenge.selector} instead of checkout CTA`,
          );
          handshakeCheck = makeCheck(
            "checkout_handshake",
            "Checkout Handshake Probe",
            "warn",
            `Blocked by anti-bot challenge (${antiBotChallenge.provider})`,
            `Checkout click probe skipped due to ${antiBotChallenge.selector}`,
          );
        } else {
          ctaDesktopCheck = makeCheck(
            "cta_desktop",
            "Desktop CTA Visibility",
            "fail",
            input.ctaText
              ? `No CTA found matching "${input.ctaText}"`
              : "No checkout or signup CTA button found",
          );
          handshakeCheck = makeCheck(
            "checkout_handshake",
            "Checkout Handshake Probe",
            "fail",
            "No desktop CTA available to probe",
          );
        }
      } else if (!desktopInspection.visible) {
        ctaDesktopCheck = makeCheck(
          "cta_desktop",
          "Desktop CTA Visibility",
          "fail",
          `CTA "${desktopInspection.ctaLabel}" is hidden on 1280x800 desktop`,
        );
        handshakeCheck = makeCheck(
          "checkout_handshake",
          "Checkout Handshake Probe",
          "fail",
          "Desktop CTA is hidden",
        );
      } else if (desktopInspection.occluded) {
        ctaDesktopCheck = makeCheck(
          "cta_desktop",
          "Desktop CTA Visibility",
          "fail",
          `CTA "${desktopInspection.ctaLabel}" occluded on desktop by ${desktopInspection.occludedBy}`,
        );
        handshakeCheck = makeCheck(
          "checkout_handshake",
          "Checkout Handshake Probe",
          "fail",
          `Desktop CTA occluded by ${desktopInspection.occludedBy}`,
        );
      } else {
        ctaDesktopCheck = makeCheck(
          "cta_desktop",
          "Desktop CTA Visibility",
          "pass",
          `CTA "${desktopInspection.ctaLabel}" is visible and clickable (1280x800)`,
          desktopInspection.ctaHref
            ? `href=${redactSensitiveUrl(desktopInspection.ctaHref)}`
            : undefined,
        );

        captureDesktopNetwork = false;
        handshakeCheck = await probeCheckoutClick(
          desktopPage,
          input.expectedCheckoutHost,
        );
      }

      if (tracingStarted) {
        try {
          await desktopContext.tracing.stop({ path: tempTracePath });
          capturedTempTrace = fs.existsSync(tempTracePath);
        } catch {
          capturedTempTrace = false;
        }
      }

      activeContext = null;
      await desktopContext.close().catch(() => {});

      throwIfAborted();
      options.onStep?.(
        "mobile_started",
        "Loading mobile viewport (390x844)...",
      );

      // 2. Mobile Audit (390x844)
      const mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      activeContext = mobileContext;

      await attachSsrfRouteInterceptor(mobileContext, {
        allowLocalhost: options.allowLocalhost,
        dnsLookup: options.dnsLookup,
        onBlocked: (blockedUrl, reason) => {
          const safeBlocked = redactSensitiveUrl(blockedUrl);
          ssrfBlockedReasons.push(`${safeBlocked}: ${reason}`);
          recordNetwork({
            viewport: "mobile",
            url: safeBlocked,
            method: "BLOCKED",
            resourceType: "ssrf",
            status: null,
            errorText: `SSRF blocked: ${reason}`,
          });
        },
      });

      const mobilePage = await mobileContext.newPage();

      mobilePage.on("pageerror", (err) => {
        recordConsole({
          viewport: "mobile",
          source: "pageerror",
          message: err.message,
        });
      });

      mobilePage.on("console", (msg) => {
        if (msg.type() === "error") {
          recordConsole({
            viewport: "mobile",
            source: "console.error",
            message: msg.text(),
          });
        }
      });

      mobilePage.on("requestfailed", (req) => {
        if (isIgnoredFavicon(req.url(), null)) return;
        recordNetwork({
          viewport: "mobile",
          url: req.url(),
          method: req.method(),
          resourceType: req.resourceType(),
          status: null,
          errorText: req.failure()?.errorText ?? "Request failed",
        });
      });

      mobilePage.on("response", (res) => {
        if (res.status() < 400) return;
        if (isIgnoredFavicon(res.url(), res.status())) return;
        recordNetwork({
          viewport: "mobile",
          url: res.url(),
          method: res.request().method(),
          resourceType: res.request().resourceType(),
          status: res.status(),
          errorText: `HTTP ${res.status()}${res.statusText() ? ` ${res.statusText()}` : ""}`,
        });
      });

      let mobileInspection: CtaInspectionResult | null = null;
      if (desktopReachable) {
        try {
          await mobilePage.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: pageTimeoutMs,
          });
          throwIfAborted();
          await mobilePage
            .waitForLoadState("networkidle", { timeout: 2500 })
            .catch(() => {});
          await mobilePage.waitForTimeout(350);
          throwIfAborted();

          const mobileShotBytes = await mobilePage.screenshot({
            fullPage: false,
          });
          await saveArtifact(mobileFilename, mobileShotBytes);
          mobileScreenshot = mobileFilename;

          mobileInspection = await inspectViewportCtaAndPricing(
            mobilePage,
            input.ctaText,
            input.expectedPrice,
          );
        } catch (err) {
          throwIfAborted();
          mobileInspection = null;
        }
      }

      if (!desktopReachable || !mobileInspection) {
        if (antiBotChallenge.detected) {
          ctaMobileCheck = makeCheck(
            "cta_mobile",
            "Mobile CTA & Occlusion (390x844)",
            "warn",
            `Blocked by anti-bot challenge (${antiBotChallenge.provider})`,
            `Mobile check skipped due to ${antiBotChallenge.selector}`,
          );
        } else {
          ctaMobileCheck = makeCheck(
            "cta_mobile",
            "Mobile CTA & Occlusion (390x844)",
            "fail",
            "Mobile viewport audit failed to complete",
          );
        }
      } else if (!mobileInspection.found) {
        if (antiBotChallenge.detected) {
          ctaMobileCheck = makeCheck(
            "cta_mobile",
            "Mobile CTA & Occlusion (390x844)",
            "warn",
            `Blocked by anti-bot challenge (${antiBotChallenge.provider}) — CTA inaccessible`,
            `Detected ${antiBotChallenge.selector} on page`,
          );
        } else {
          ctaMobileCheck = makeCheck(
            "cta_mobile",
            "Mobile CTA & Occlusion (390x844)",
            "fail",
            "CTA missing on mobile viewport (390x844)",
          );
        }
      } else if (!mobileInspection.visible) {
        ctaMobileCheck = makeCheck(
          "cta_mobile",
          "Mobile CTA & Occlusion (390x844)",
          "fail",
          `CTA "${mobileInspection.ctaLabel}" hidden on 390x844 mobile`,
        );
      } else if (mobileInspection.occluded) {
        ctaMobileCheck = makeCheck(
          "cta_mobile",
          "Mobile CTA & Occlusion (390x844)",
          "fail",
          `Blocked on 390x844 mobile by ${mobileInspection.occludedBy}`,
          `elementFromPoint at CTA center hit ${mobileInspection.occludedBy} instead of "${mobileInspection.ctaLabel}"`,
        );
      } else {
        ctaMobileCheck = makeCheck(
          "cta_mobile",
          "Mobile CTA & Occlusion (390x844)",
          "pass",
          `CTA "${mobileInspection.ctaLabel}" unobstructed on 390x844 mobile`,
        );
      }

      activeContext = null;
      await mobileContext.close().catch(() => {});

      options.onStep?.(
        "mobile_captured",
        "Captured mobile viewport and occlusion analysis.",
      );
      options.onStep?.("handshake_complete", handshakeCheck.summary);

      // 3. Pricing Check
      if (!desktopReachable || !desktopInspection) {
        if (antiBotChallenge.detected) {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "warn",
            `Pricing obscured by anti-bot challenge (${antiBotChallenge.provider})`,
          );
        } else {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "fail",
            "Pricing could not be checked because page failed to load",
          );
        }
      } else if (input.expectedPrice && input.expectedPrice.trim()) {
        const desktopFound = desktopInspection.expectedPriceFound === true;
        const mobileFound = mobileInspection?.expectedPriceFound === true;
        if (desktopFound && mobileFound) {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "pass",
            `Expected price "${input.expectedPrice.trim()}" visible on desktop & mobile`,
          );
        } else if (desktopFound || mobileFound) {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "warn",
            `Expected price "${input.expectedPrice.trim()}" visible on only one viewport`,
          );
        } else if (antiBotChallenge.detected) {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "warn",
            `Expected price "${input.expectedPrice.trim()}" obscured by anti-bot challenge (${antiBotChallenge.provider})`,
          );
        } else {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "fail",
            `Expected price "${input.expectedPrice.trim()}" not found in visible page text`,
          );
        }
      } else {
        const detected = desktopInspection.detectedPrices;
        if (
          detected.length === 0 &&
          antiBotChallenge.detected &&
          !desktopInspection.found
        ) {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "warn",
            `Pricing hidden behind anti-bot challenge (${antiBotChallenge.provider})`,
          );
        } else {
          pricingCheck = makeCheck(
            "pricing",
            "Pricing Visibility",
            "pass",
            detected.length > 0
              ? `Detected pricing text: ${detected.join(", ")}`
              : "No expected price rule configured",
          );
        }
      }

      // 4. Console & Network Health
      const totalConsole = consoleErrors.length;
      const totalNetwork = networkFailures.length;
      const consoleNetworkCheck =
        totalConsole === 0 && totalNetwork === 0
          ? makeCheck(
              "console_network",
              "Console & Network Health",
              "pass",
              "0 console errors and 0 failed requests",
            )
          : makeCheck(
              "console_network",
              "Console & Network Health",
              "fail",
              `Captured ${totalConsole} console error(s) and ${totalNetwork} network failure(s)`,
              [
                ...consoleErrors
                  .slice(0, 2)
                  .map((e) => `[${e.viewport}] ${e.message}`),
                ...networkFailures
                  .slice(0, 2)
                  .map((n) => `[${n.viewport}] ${n.status ?? "ERR"} ${n.url}`),
              ].join(" | "),
            );

      const checks: AuditCheck[] = [
        availabilityCheck!,
        consoleNetworkCheck,
        ctaDesktopCheck,
        ctaMobileCheck,
        pricingCheck,
        handshakeCheck,
      ];

      const { score, status } = computeAuditSummary(checks);

      if (capturedTempTrace && status === "fail") {
        const traceBytes = await fs.promises.readFile(tempTracePath);
        await saveArtifact(traceFilename, traceBytes);
        traceArtifact = traceFilename;
      }

      const completedAtMs = Date.now();
      const durationMs = Math.max(1, completedAtMs - startedAtMs);
      const completedAtIso = new Date(completedAtMs).toISOString();

      return {
        id: runId,
        workspaceId: input.workspaceId ?? null,
        monitorId: input.monitorId ?? null,
        targetUrl: storedTargetUrl,
        triggerSource: input.triggerSource ?? "manual",
        jobStatus: "completed",
        status,
        score,
        durationMs,
        checks,
        consoleErrors,
        networkFailures,
        desktopScreenshot,
        mobileScreenshot,
        traceArtifact,
        errorMessage: null,
        shareSlug,
        isPublic: input.isPublic ?? true,
        startedAt: startedAtIso,
        completedAt: completedAtIso,
        createdAt: completedAtIso,
      };
    } finally {
      abortController.signal.removeEventListener("abort", onRunAborted);
      if (activeContext) {
        await (activeContext as BrowserContext).close().catch(() => {});
      }
      await fs.promises.unlink(tempTracePath).catch(() => {});
    }
  };

  try {
    if (options.browserPool) {
      return await raceWithAbort(
        options.browserPool.runWithBrowser(executeWithBrowser),
        abortController.signal,
      );
    }

    const browser = await raceWithAbort(
      chromium.launch({ headless: true }),
      abortController.signal,
    );
    try {
      return await raceWithAbort(
        executeWithBrowser(browser),
        abortController.signal,
      );
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    clearTimeout(hardTimer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function sendFailureAlert(
  webhookUrl: string,
  run: AuditRun,
  fetcherOrOptions?: FetchLike | SafeWebhookFetchOptions,
): Promise<AlertSendResult> {
  const safeTargetUrl = redactSensitiveUrl(run.targetUrl);
  const failingChecks = run.checks
    .filter((c) => c.status === "fail")
    .map((c) => ({
      id: c.id,
      label: c.label,
      summary: c.summary,
    }));

  const payload: Record<string, unknown> = {
    text: `[CheckoutGuard] ${run.status.toUpperCase()} (${run.score}/100) — ${safeTargetUrl}`,
    event: "checkoutguard.audit.failed",
    monitorId: run.monitorId,
    runId: run.id,
    shareSlug: run.shareSlug,
    targetUrl: safeTargetUrl,
    status: run.status,
    score: run.score,
    durationMs: run.durationMs,
    failingChecks,
    consoleErrorCount: run.consoleErrors.length,
    networkFailureCount: run.networkFailures.length,
    traceArtifact: run.traceArtifact,
    createdAt: run.createdAt,
  };

  const safeOptions: SafeWebhookFetchOptions =
    typeof fetcherOrOptions === "function"
      ? { fetcher: fetcherOrOptions }
      : (fetcherOrOptions ?? {});

  try {
    const response = await safeWebhookFetch(
      webhookUrl,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "CheckoutGuard/0.2",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      },
      safeOptions,
    );

    return {
      status: response.ok ? "sent" : "failed",
      httpStatus: response.status,
      payload,
    };
  } catch {
    return {
      status: "failed",
      httpStatus: null,
      payload,
    };
  }
}
