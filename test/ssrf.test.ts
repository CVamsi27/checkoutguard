import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { chromium } from "playwright";
import {
  attachSsrfRouteInterceptor,
  redactSensitiveUrl,
  resolveAndValidateUrl,
  safeWebhookFetch,
  UrlValidationError,
  type DnsLookupFn,
} from "../src/server/ssrf.ts";

describe("resolveAndValidateUrl (DNS rebinding / poisoning protection)", () => {
  it("accepts domains resolving solely to public IPv4 or IPv6 addresses", async () => {
    const publicLookup: DnsLookupFn = async () => ["93.184.216.34"];
    const url = await resolveAndValidateUrl("https://saas.example.com/pricing", {
      allowLocalhost: false,
      dnsLookup: publicLookup,
    });
    assert.equal(url.hostname, "saas.example.com");

    const publicV6Lookup: DnsLookupFn = async () => [
      "2606:2800:220:1:248:1893:25c8:1946",
    ];
    const urlV6 = await resolveAndValidateUrl("https://v6.example.com/pricing", {
      allowLocalhost: false,
      dnsLookup: publicV6Lookup,
    });
    assert.equal(urlV6.hostname, "v6.example.com");
  });

  it("rejects DNS records resolving to loopback, IMDS metadata, RFC1918, CGNAT, or ULA when allowLocalhost is false", async () => {
    const poisonedPayloads: string[][] = [
      ["127.0.0.1"],
      ["169.254.169.254"],
      ["10.0.0.5"],
      ["172.16.4.12"],
      ["192.168.1.1"],
      ["100.64.10.2"],
      ["::1"],
      ["fc00::1"],
      ["fe80::1"],
      ["::ffff:169.254.169.254"],
      ["93.184.216.34", "127.0.0.1"],
      [],
    ];

    for (const addresses of poisonedPayloads) {
      await assert.rejects(
        () =>
          resolveAndValidateUrl("https://rebind.attacker.test/pricing", {
            allowLocalhost: false,
            dnsLookup: async () => addresses,
          }),
        UrlValidationError,
        `Expected DNS result ${JSON.stringify(addresses)} to be rejected`,
      );
    }
  });

  it("allows localhost targets when allowLocalhost is true", async () => {
    const url = await resolveAndValidateUrl(
      "http://127.0.0.1:4511/demo/healthy-saas",
      {
        allowLocalhost: true,
      },
    );
    assert.equal(url.hostname, "127.0.0.1");
  });
});

describe("redactSensitiveUrl", () => {
  it("redacts sensitive query parameter values while preserving non-sensitive params", () => {
    const raw =
      "https://example.com/pricing?plan=pro&token=tok_live_123&api_key=sk_123&apikey=abc&secret=s1&auth=a1&code=c1&password=p1&sig=sig1&session=sess1&access_token=at1&key=k1&coupon=SPRING20";
    const redacted = redactSensitiveUrl(raw);

    assert.ok(redacted.includes("plan=pro"));
    assert.ok(redacted.includes("coupon=SPRING20"));
    assert.ok(redacted.includes("token=[REDACTED]"));
    assert.ok(redacted.includes("api_key=[REDACTED]"));
    assert.ok(redacted.includes("apikey=[REDACTED]"));
    assert.ok(redacted.includes("secret=[REDACTED]"));
    assert.ok(redacted.includes("auth=[REDACTED]"));
    assert.ok(redacted.includes("code=[REDACTED]"));
    assert.ok(redacted.includes("password=[REDACTED]"));
    assert.ok(redacted.includes("sig=[REDACTED]"));
    assert.ok(redacted.includes("session=[REDACTED]"));
    assert.ok(redacted.includes("access_token=[REDACTED]"));
    assert.ok(redacted.includes("key=[REDACTED]"));

    for (const leaked of [
      "tok_live_123",
      "sk_123",
      "sess1",
      "at1",
      "sig1",
    ]) {
      assert.ok(!redacted.includes(leaked), `Expected ${leaked} to be redacted`);
    }
  });

  it("preserves clean non-sensitive URLs unchanged", () => {
    const clean = "https://example.com/pricing?plan=pro&currency=USD";
    assert.equal(redactSensitiveUrl(clean), clean);
  });
});

describe("safeWebhookFetch", () => {
  it("rejects webhooks resolving to private IPs before invoking fetch", async () => {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        safeWebhookFetch(
          "https://hooks.poisoned.test/alert",
          { method: "POST", body: "{}" },
          {
            allowLocalhost: false,
            dnsLookup: async () => ["169.254.169.254"],
            fetcher: async () => {
              fetchCalled = true;
              return new Response("ok");
            },
          },
        ),
      UrlValidationError,
    );
    assert.equal(fetchCalled, false);
  });

  it("passes redirect: error and fails cleanly when webhook responds with HTTP 302 -> 169.254.169.254", async (t) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, {
        Location: "http://169.254.169.254/latest/meta-data/",
      });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const { port } = server.address() as AddressInfo;
    await assert.rejects(() =>
      safeWebhookFetch(
        `http://127.0.0.1:${port}/webhook`,
        {
          method: "POST",
          body: JSON.stringify({ event: "test" }),
        },
        { allowLocalhost: true },
      ),
    );
  });
});

describe("attachSsrfRouteInterceptor (Playwright real browser)", () => {
  it("blocks 302 redirects to 169.254.169.254 and internal subresources when allowLocalhost is false", async (t) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/healthy") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><body><h1>Public Page</h1></body></html>");
        return;
      }
      if (req.url === "/redirect-meta") {
        res.writeHead(302, {
          Location: "http://169.254.169.254/latest/meta-data/",
        });
        res.end();
        return;
      }
      if (req.url === "/sub-redirect") {
        res.writeHead(302, { Location: "http://127.0.0.1:9/internal-api" });
        res.end();
        return;
      }
      if (req.url === "/iframe-redirect") {
        res.writeHead(302, {
          Location: "http://169.254.169.254/latest/meta-data/iam",
        });
        res.end();
        return;
      }
      if (req.url === "/subresource-ssrf") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body>
          <iframe src="/iframe-redirect"></iframe>
          <script>
            fetch("http://10.0.0.12/admin").catch(() => {});
            fetch("/sub-redirect").catch(() => {});
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const { port } = server.address() as AddressInfo;
    const browser = await chromium.launch({
      headless: true,
      args: ["--host-resolver-rules=MAP public-target.example 127.0.0.1"],
    });
    t.after(async () => {
      await browser.close().catch(() => {});
    });

    const blocked: Array<{ url: string; reason: string }> = [];
    const context = await browser.newContext();
    t.after(async () => {
      await context.close().catch(() => {});
    });

    const testDnsLookup: DnsLookupFn = async (hostname) => {
      if (hostname === "public-target.example") {
        return ["93.184.216.34"];
      }
      return ["127.0.0.1"];
    };

    await attachSsrfRouteInterceptor(context, {
      allowLocalhost: false,
      dnsLookup: testDnsLookup,
      onBlocked: (url, reason) => {
        blocked.push({ url, reason });
      },
    });

    const page = await context.newPage();

    // 1. Healthy public-mapped target loads cleanly
    const healthyRes = await page.goto(
      `http://public-target.example:${port}/healthy`,
    );
    assert.equal(healthyRes?.status(), 200);
    assert.equal(blocked.length, 0);

    // 2. Main navigation returning 302 -> 169.254.169.254 is blocked before connecting
    await assert.rejects(() =>
      page.goto(`http://public-target.example:${port}/redirect-meta`),
    );
    assert.ok(
      blocked.some((entry) =>
        entry.url.startsWith("http://169.254.169.254/latest/meta-data/"),
      ),
      `Expected metadata redirect to be recorded in onBlocked, got: ${JSON.stringify(blocked)}`,
    );

    // 3. Direct private fetch, fetch redirect, and iframe redirect are all blocked
    blocked.length = 0;
    const subPage = await context.newPage();
    await subPage.goto(`http://public-target.example:${port}/subresource-ssrf`);
    await subPage.waitForTimeout(400);

    assert.ok(
      blocked.some((b) => b.url.includes("10.0.0.12")),
      `Expected 10.0.0.12 subresource fetch to be blocked, got: ${JSON.stringify(blocked)}`,
    );
    assert.ok(
      blocked.some((b) => b.url.includes("127.0.0.1:9/internal-api")),
      `Expected 127.0.0.1 subresource redirect to be blocked, got: ${JSON.stringify(blocked)}`,
    );
    assert.ok(
      blocked.some((b) => b.url.includes("169.254.169.254/latest/meta-data/iam")),
      `Expected iframe metadata redirect to be blocked, got: ${JSON.stringify(blocked)}`,
    );
  });

  it("allows localhost demo traffic seamlessly when allowLocalhost is true", async (t) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><body>OK</body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as AddressInfo;

    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close().catch(() => {});
    });

    const context = await browser.newContext();
    t.after(async () => {
      await context.close().catch(() => {});
    });

    const blocked: string[] = [];
    await attachSsrfRouteInterceptor(context, {
      allowLocalhost: true,
      onBlocked: (url) => blocked.push(url),
    });

    const page = await context.newPage();
    const res = await page.goto(`http://127.0.0.1:${port}/`);
    assert.equal(res?.status(), 200);
    assert.equal(blocked.length, 0);
  });
});
