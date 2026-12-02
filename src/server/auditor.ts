import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { chromium, type Page, type Response } from "playwright";
import type {
  AlertStatus,
  AuditCheck,
  AuditRun,
  AuditStatus,
  ConsoleErrorEntry,
  NetworkFailureEntry,
  TriggerSource,
} from "../shared/types.ts";
import { generateShareSlug } from "./db.ts";

export class UrlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UrlValidationError";
  }
}

export interface ValidateUrlOptions {
  allowLocalhost?: boolean;
}

export interface RunAuditInput {
  url: string;
  ctaText?: string | null;
  expectedPrice?: string | null;
  expectedCheckoutHost?: string | null;
  triggerSource?: TriggerSource;
  monitorId?: string | null;
}

export interface RunAuditOptions {
  artifactsDir: string;
  allowLocalhost?: boolean;
  timeoutMs?: number;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<globalThis.Response>;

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

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isPrivateOrLoopbackIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const noZone = rawIp.split("%")[0].toLowerCase();
  const [head, tail] = noZone.split("::");
  if (noZone.split("::").length > 2) {
    return null;
  }

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(token);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(head ?? "");
  const right = tail !== undefined ? parseSide(tail) : [];
  if (!left || !right) {
    return null;
  }

  if (tail === undefined) {
    return left.length === 8 ? left : null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPrivateOrLoopbackIp(hostname: string): boolean {
  const bare = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;

  const ipVersion = net.isIP(bare);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(bare);
    return octets ? isPrivateOrLoopbackIpv4(octets) : true;
  }

  if (ipVersion === 6) {
    const groups = expandIpv6Groups(bare);
    if (!groups) return true;

    const allZero = groups.every((g) => g === 0);
    if (allZero) return true; // ::

    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true; // ::1

    const first = groups[0];
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local

    // IPv4-mapped ::ffff:0:0/96
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isV4Mapped) {
      const a = (groups[6] >> 8) & 0xff;
      const b = groups[6] & 0xff;
      const c = (groups[7] >> 8) & 0xff;
      const d = groups[7] & 0xff;
      return isPrivateOrLoopbackIpv4([a, b, c, d]);
    }
  }

  return false;
}

export function validateTargetUrl(
  rawUrl: string,
  options?: ValidateUrlOptions,
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new UrlValidationError("Target URL is required.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UrlValidationError("Invalid URL format. Include http:// or https://.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UrlValidationError("Only http:// and https:// URLs are supported.");
  }

  const allowLocalhost =
    options?.allowLocalhost ?? process.env.ALLOW_LOCALHOST_TARGETS !== "false";

  if (!allowLocalhost) {
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      isPrivateOrLoopbackIp(host)
    ) {
      throw new UrlValidationError(
        `Blocked private or loopback host "${parsed.hostname}" (ALLOW_LOCALHOST_TARGETS is disabled).`,
      );
    }
  }

  return parsed;
}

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

      const expectedPriceFound = priceNeedle && priceNeedle.trim()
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

      matchedEl.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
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
      await opened.waitForLoadState("domcontentloaded", { timeout: 4000 }).catch(() => {});
      await opened.waitForTimeout(150);
      const destUrl = opened.url();
      const destStatus = popupStatus ?? 200;

      if (destStatus >= 400) {
        return makeCheck(
          "checkout_handshake",
          "Checkout Handshake Probe",
          "fail",
          `Popup checkout returned HTTP ${destStatus}`,
          destUrl,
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
        `${destUrl} — ${hostMatch.reason}`,
      );
    }

    if (navResponse !== null || page.url() !== initialUrl) {
      await page.waitForLoadState("domcontentloaded", { timeout: 3500 }).catch(() => {});
      const destUrl = page.url();
      const captured = navResponse as Response | null;
      const destStatus = captured ? captured.status() : 200;

      if (destStatus >= 400) {
        return makeCheck(
          "checkout_handshake",
          "Checkout Handshake Probe",
          "fail",
          `Checkout destination returned HTTP ${destStatus}`,
          destUrl,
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
        `${destUrl} — ${hostMatch.reason}`,
      );
    }

    // Check if an in-page checkout modal or SPA state opened without full navigation
    await page.waitForTimeout(250);
    return makeCheck(
      "checkout_handshake",
      "Checkout Handshake Probe",
      "warn",
      "CTA clicked without full navigation or popup",
      `URL remained ${page.url()} (embedded modal or disabled handler)`,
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

export async function runMoneyPathAudit(
  input: RunAuditInput,
  options: RunAuditOptions,
): Promise<AuditRun> {
  const validatedUrl = validateTargetUrl(input.url, {
    allowLocalhost: options.allowLocalhost,
  });
  const targetUrl = validatedUrl.toString();
  const timeoutMs = options.timeoutMs ?? 15000;

  fs.mkdirSync(options.artifactsDir, { recursive: true });

  const runId = crypto.randomUUID();
  const shareSlug = generateShareSlug();
  const desktopFilename = `desktop-${runId}.png`;
  const mobileFilename = `mobile-${runId}.png`;
  const startedAt = Date.now();

  const consoleErrors: ConsoleErrorEntry[] = [];
  const networkFailures: NetworkFailureEntry[] = [];
  const seenConsole = new Set<string>();
  const seenNetwork = new Set<string>();

  const recordConsole = (entry: ConsoleErrorEntry) => {
    const key = `${entry.viewport}|${entry.source}|${entry.message}`;
    if (!seenConsole.has(key)) {
      seenConsole.add(key);
      consoleErrors.push(entry);
    }
  };

  const recordNetwork = (entry: NetworkFailureEntry) => {
    const key = `${entry.viewport}|${entry.method}|${entry.url}|${entry.status ?? "err"}`;
    if (!seenNetwork.has(key)) {
      seenNetwork.add(key);
      networkFailures.push(entry);
    }
  };

  const browser = await chromium.launch({ headless: true });

  let desktopScreenshot: string | null = null;
  let mobileScreenshot: string | null = null;
  let availabilityCheck: AuditCheck;
  let ctaDesktopCheck: AuditCheck;
  let ctaMobileCheck: AuditCheck;
  let pricingCheck: AuditCheck;
  let handshakeCheck: AuditCheck;

  try {
    // 1. Desktop Audit (1280x800)
    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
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

    try {
      const mainRes = await desktopPage.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      });
      await desktopPage.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
      await desktopPage.waitForTimeout(350);

      desktopMainStatus = mainRes?.status() ?? null;
      desktopReachable = mainRes !== null && desktopMainStatus !== null && desktopMainStatus < 400;

      await desktopPage.screenshot({
        path: path.join(options.artifactsDir, desktopFilename),
        fullPage: false,
      });
      desktopScreenshot = desktopFilename;

      if (desktopReachable) {
        desktopInspection = await inspectViewportCtaAndPricing(
          desktopPage,
          input.ctaText,
          input.expectedPrice,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      desktopReachable = false;
      availabilityCheck = makeCheck(
        "availability",
        "Page Availability",
        "fail",
        "Failed to load target URL",
        msg,
      );
    }

    if (desktopReachable) {
      availabilityCheck = makeCheck(
        "availability",
        "Page Availability",
        "pass",
        `Target responded with HTTP ${desktopMainStatus}`,
        targetUrl,
      );
    } else if (!availabilityCheck!) {
      availabilityCheck = makeCheck(
        "availability",
        "Page Availability",
        "fail",
        desktopMainStatus !== null
          ? `Page returned HTTP ${desktopMainStatus}`
          : "No HTTP response received",
        targetUrl,
      );
    }

    if (!desktopReachable || !desktopInspection) {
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
    } else if (!desktopInspection.found) {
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
        desktopInspection.ctaHref ? `href=${desktopInspection.ctaHref}` : undefined,
      );

      captureDesktopNetwork = false;
      handshakeCheck = await probeCheckoutClick(
        desktopPage,
        input.expectedCheckoutHost,
      );
    }

    await desktopContext.close().catch(() => {});

    // 2. Mobile Audit (390x844)
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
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
          timeout: timeoutMs,
        });
        await mobilePage.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
        await mobilePage.waitForTimeout(350);

        await mobilePage.screenshot({
          path: path.join(options.artifactsDir, mobileFilename),
          fullPage: false,
        });
        mobileScreenshot = mobileFilename;

        mobileInspection = await inspectViewportCtaAndPricing(
          mobilePage,
          input.ctaText,
          input.expectedPrice,
        );
      } catch {
        mobileInspection = null;
      }
    }

    if (!desktopReachable || !mobileInspection) {
      ctaMobileCheck = makeCheck(
        "cta_mobile",
        "Mobile CTA & Occlusion (390x844)",
        "fail",
        "Mobile viewport audit failed to complete",
      );
    } else if (!mobileInspection.found) {
      ctaMobileCheck = makeCheck(
        "cta_mobile",
        "Mobile CTA & Occlusion (390x844)",
        "fail",
        "CTA missing on mobile viewport (390x844)",
      );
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

    await mobileContext.close().catch(() => {});

    // 3. Pricing Check
    if (!desktopReachable || !desktopInspection) {
      pricingCheck = makeCheck(
        "pricing",
        "Pricing Visibility",
        "fail",
        "Pricing could not be checked because page failed to load",
      );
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
      pricingCheck = makeCheck(
        "pricing",
        "Pricing Visibility",
        "pass",
        detected.length > 0
          ? `Detected pricing text: ${detected.join(", ")}`
          : "No expected price rule configured",
      );
    }
  } finally {
    await browser.close().catch(() => {});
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
            ...consoleErrors.slice(0, 2).map((e) => `[${e.viewport}] ${e.message}`),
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
  const durationMs = Math.max(1, Date.now() - startedAt);
  const createdAt = new Date().toISOString();

  return {
    id: runId,
    monitorId: input.monitorId ?? null,
    targetUrl,
    triggerSource: input.triggerSource ?? "manual",
    status,
    score,
    durationMs,
    checks,
    consoleErrors,
    networkFailures,
    desktopScreenshot,
    mobileScreenshot,
    shareSlug,
    createdAt,
  };
}

export async function sendFailureAlert(
  webhookUrl: string,
  run: AuditRun,
  fetcher?: FetchLike,
): Promise<AlertSendResult> {
  const failingChecks = run.checks
    .filter((c) => c.status === "fail")
    .map((c) => ({
      id: c.id,
      label: c.label,
      summary: c.summary,
    }));

  const payload: Record<string, unknown> = {
    text: `[CheckoutGuard] ${run.status.toUpperCase()} (${run.score}/100) — ${run.targetUrl}`,
    event: "checkoutguard.audit.failed",
    monitorId: run.monitorId,
    runId: run.id,
    shareSlug: run.shareSlug,
    targetUrl: run.targetUrl,
    status: run.status,
    score: run.score,
    durationMs: run.durationMs,
    failingChecks,
    consoleErrorCount: run.consoleErrors.length,
    networkFailureCount: run.networkFailures.length,
    createdAt: run.createdAt,
  };

  const activeFetch: FetchLike = fetcher ?? globalThis.fetch;

  try {
    const response = await activeFetch(webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "CheckoutGuard/0.1",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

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
