import dns from "node:dns/promises";
import net from "node:net";
import type { BrowserContext, Page } from "playwright";

export class UrlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UrlValidationError";
  }
}

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

export interface ValidateUrlOptions {
  allowLocalhost?: boolean;
  dnsLookup?: DnsLookupFn;
}

export interface SsrfRouteOptions extends ValidateUrlOptions {
  onBlocked?: (url: string, reason: string) => void;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<globalThis.Response>;

export interface SafeWebhookFetchOptions extends ValidateUrlOptions {
  fetcher?: FetchLike;
}

const SENSITIVE_QUERY_PARAMS = new Set([
  "token",
  "api_key",
  "apikey",
  "secret",
  "auth",
  "code",
  "password",
  "sig",
  "session",
  "access_token",
  "key",
]);

export const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((record) => record.address);
};

function resolveAllowLocalhost(options?: ValidateUrlOptions): boolean {
  return options?.allowLocalhost ?? process.env.ALLOW_LOCALHOST_TARGETS !== "false";
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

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
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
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

export function isPrivateOrLoopbackIp(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname.trim().replace(/\.+$/, ""));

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
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
      return true; // 100::/64 discard prefix
    }

    // IPv4-mapped ::ffff:0:0/96
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isV4Mapped) {
      return isPrivateOrLoopbackIpv4([
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ]);
    }

    // Deprecated IPv4-compatible ::/96
    const isV4Compatible = groups.slice(0, 6).every((g) => g === 0);
    if (isV4Compatible) {
      return isPrivateOrLoopbackIpv4([
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ]);
    }

    // NAT64 well-known prefix 64:ff9b::/96
    const isNat64 =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups.slice(2, 6).every((g) => g === 0);
    if (isNat64) {
      return isPrivateOrLoopbackIpv4([
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ]);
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

  const allowLocalhost = resolveAllowLocalhost(options);

  if (!allowLocalhost) {
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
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

export async function resolveAndValidateUrl(
  rawUrl: string,
  options?: ValidateUrlOptions,
): Promise<URL> {
  const parsed = validateTargetUrl(rawUrl, options);
  const allowLocalhost = resolveAllowLocalhost(options);

  if (allowLocalhost) {
    return parsed;
  }

  const bareHost = stripIpv6Brackets(parsed.hostname.toLowerCase().replace(/\.+$/, ""));
  if (net.isIP(bareHost) !== 0) {
    return parsed;
  }

  const lookup = options?.dnsLookup ?? defaultDnsLookup;
  let addresses: string[];
  try {
    addresses = await lookup(bareHost);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new UrlValidationError(
      `DNS lookup failed for "${parsed.hostname}": ${detail}`,
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new UrlValidationError(
      `DNS resolution returned no IP addresses for "${parsed.hostname}".`,
    );
  }

  for (const addr of addresses) {
    if (net.isIP(stripIpv6Brackets(addr)) === 0 || isPrivateOrLoopbackIp(addr)) {
      throw new UrlValidationError(
        `Blocked host "${parsed.hostname}" resolving to private or reserved IP "${addr}".`,
      );
    }
  }

  return parsed;
}

function isSafeInlineProtocol(rawUrl: string): boolean {
  const lower = rawUrl.trim().toLowerCase();
  return (
    lower === "about:blank" ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:")
  );
}

export async function attachSsrfRouteInterceptor(
  context: BrowserContext,
  options?: SsrfRouteOptions,
): Promise<void> {
  const allowLocalhost = resolveAllowLocalhost(options);
  const attachedPages = new WeakMap<Page, Promise<void>>();

  const validateRequestUrl = async (
    reqUrl: string,
  ): Promise<{ allowed: true } | { allowed: false; reason: string }> => {
    if (isSafeInlineProtocol(reqUrl)) {
      return { allowed: true };
    }
    try {
      await resolveAndValidateUrl(reqUrl, options);
      return { allowed: true };
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : "Blocked by SSRF policy";
      return { allowed: false, reason };
    }
  };

  // Chromium's Fetch CDP domain sees server-side 30x redirect hops that Playwright's
  // context.route() does not re-emit, allowing redirect SSRF checks before connecting.
  const ensureRedirectGuard = (page: Page): Promise<void> => {
    let pending = attachedPages.get(page);
    if (!pending) {
      pending = (async () => {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
        cdp.on("Fetch.requestPaused", async (event) => {
          const reqUrl = event.request.url;
          const verdict = await validateRequestUrl(reqUrl);
          if (!verdict.allowed) {
            options?.onBlocked?.(reqUrl, verdict.reason);
            await cdp
              .send("Fetch.failRequest", {
                requestId: event.requestId,
                errorReason: "BlockedByClient",
              })
              .catch(() => {});
            return;
          }
          await cdp
            .send("Fetch.continueRequest", { requestId: event.requestId })
            .catch(() => {});
        });
      })().catch(() => {});
      attachedPages.set(page, pending);
    }
    return pending;
  };

  if (!allowLocalhost) {
    context.on("page", (page) => {
      void ensureRedirectGuard(page);
    });
    await Promise.all(context.pages().map((page) => ensureRedirectGuard(page)));
  }

  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    if (!allowLocalhost) {
      const page = route.request().frame()?.page();
      if (page) {
        await ensureRedirectGuard(page);
      }
    }

    const verdict = await validateRequestUrl(reqUrl);
    if (!verdict.allowed) {
      options?.onBlocked?.(reqUrl, verdict.reason);
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }

    await route.continue().catch(() => {});
  });
}

export async function safeWebhookFetch(
  webhookUrl: string,
  init?: RequestInit,
  options?: SafeWebhookFetchOptions,
): Promise<globalThis.Response> {
  const validated = await resolveAndValidateUrl(webhookUrl, options);
  const activeFetch: FetchLike = options?.fetcher ?? globalThis.fetch;
  return activeFetch(validated.toString(), {
    ...init,
    redirect: "error",
  });
}

export function redactSensitiveUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return rawUrl;
  }

  let changed = false;
  let userInfo = "";
  if (parsed.username || parsed.password) {
    const user = parsed.username;
    const pass = parsed.password ? "[REDACTED]" : "";
    if (parsed.password) {
      changed = true;
    }
    userInfo = pass ? `${user}:${pass}@` : `${user}@`;
  }

  const queryParts: string[] = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_PARAMS.has(key.trim().toLowerCase())) {
      changed = true;
      queryParts.push(`${encodeURIComponent(key)}=[REDACTED]`);
    } else {
      queryParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
  }

  if (!changed) {
    return parsed.toString();
  }

  const originWithAuth = `${parsed.protocol}//${userInfo}${parsed.host}`;
  const queryString = queryParts.length > 0 ? `?${queryParts.join("&")}` : "";
  return `${originWithAuth}${parsed.pathname}${queryString}${parsed.hash}`;
}
