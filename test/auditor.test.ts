import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AuditCheck } from "../src/shared/types.ts";
import {
  computeAuditSummary,
  matchesBillingDestination,
  UrlValidationError,
  validateTargetUrl,
} from "../src/server/auditor.ts";
import { renderStatusBadgeSvg } from "../src/server/badge.ts";

describe("validateTargetUrl", () => {
  it("accepts valid public http and https URLs", () => {
    const httpsUrl = validateTargetUrl("https://example.com/pricing?plan=pro", {
      allowLocalhost: false,
    });
    assert.equal(httpsUrl.hostname, "example.com");

    const httpUrl = validateTargetUrl("http://acme.io/billing", {
      allowLocalhost: false,
    });
    assert.equal(httpUrl.protocol, "http:");
  });

  it("rejects empty, malformed, and non-HTTP schemes", () => {
    assert.throws(() => validateTargetUrl(""), UrlValidationError);
    assert.throws(() => validateTargetUrl("not a url"), UrlValidationError);
    assert.throws(
      () => validateTargetUrl("file:///etc/passwd"),
      UrlValidationError,
    );
    assert.throws(
      () => validateTargetUrl("javascript:alert(1)"),
      UrlValidationError,
    );
    assert.throws(
      () => validateTargetUrl("ftp://example.com/file"),
      UrlValidationError,
    );
  });

  it("blocks loopback and private IP targets when allowLocalhost is false", () => {
    const blockedTargets = [
      "http://localhost:4511/demo/healthy-saas",
      "http://127.0.0.1:4511/demo/healthy-saas",
      "http://[::1]:4511/demo",
      "http://[::ffff:127.0.0.1]/admin",
      "http://10.0.0.5/internal",
      "http://172.16.10.1/metrics",
      "http://192.168.1.25/router",
      "http://169.254.169.254/latest/meta-data/",
      "http://billing.local/pricing",
    ];

    for (const target of blockedTargets) {
      assert.throws(
        () => validateTargetUrl(target, { allowLocalhost: false }),
        UrlValidationError,
        `Expected ${target} to be blocked`,
      );
    }
  });

  it("allows localhost targets when allowLocalhost is true", () => {
    const parsed = validateTargetUrl("http://127.0.0.1:4511/demo/healthy-saas", {
      allowLocalhost: true,
    });
    assert.equal(parsed.hostname, "127.0.0.1");
  });
});

describe("computeAuditSummary", () => {
  const baseChecks = (): AuditCheck[] => [
    {
      id: "availability",
      label: "Page Availability",
      status: "pass",
      weight: 20,
      score: 20,
      summary: "HTTP 200",
    },
    {
      id: "console_network",
      label: "Console & Network Health",
      status: "pass",
      weight: 20,
      score: 20,
      summary: "Clean",
    },
    {
      id: "cta_desktop",
      label: "Desktop CTA Visibility",
      status: "pass",
      weight: 15,
      score: 15,
      summary: "Visible",
    },
    {
      id: "cta_mobile",
      label: "Mobile CTA & Occlusion",
      status: "pass",
      weight: 15,
      score: 15,
      summary: "Unobstructed",
    },
    {
      id: "pricing",
      label: "Pricing Visibility",
      status: "pass",
      weight: 10,
      score: 10,
      summary: "$19/mo visible",
    },
    {
      id: "checkout_handshake",
      label: "Checkout Handshake Probe",
      status: "pass",
      weight: 20,
      score: 20,
      summary: "Verified",
    },
  ];

  it("returns 100 and pass when all checks pass", () => {
    const result = computeAuditSummary(baseChecks());
    assert.deepEqual(result, { score: 100, status: "pass" });
  });

  it("returns warn when a non-critical warning reduces score to 90", () => {
    const checks = baseChecks();
    checks[5] = {
      ...checks[5],
      status: "warn",
      score: 10,
      summary: "Unverified checkout host",
    };
    const result = computeAuditSummary(checks);
    assert.deepEqual(result, { score: 90, status: "warn" });
  });

  it("returns fail when mobile CTA is occluded even if score is above 70", () => {
    const checks = baseChecks();
    checks[3] = {
      ...checks[3],
      status: "fail",
      score: 0,
      summary: "Occluded by cookie banner",
    };
    const result = computeAuditSummary(checks);
    assert.deepEqual(result, { score: 85, status: "fail" });
  });

  it("returns fail when checkout handshake fails", () => {
    const checks = baseChecks();
    checks[5] = {
      ...checks[5],
      status: "fail",
      score: 0,
      summary: "HTTP 500",
    };
    const result = computeAuditSummary(checks);
    assert.deepEqual(result, { score: 80, status: "fail" });
  });
});

describe("matchesBillingDestination", () => {
  it("recognizes known billing providers and demo checkout", () => {
    assert.equal(
      matchesBillingDestination("https://checkout.stripe.com/c/pay/cs_123").matched,
      true,
    );
    assert.equal(
      matchesBillingDestination("http://127.0.0.1:4511/demo/checkout?plan=pro").matched,
      true,
    );
    assert.equal(
      matchesBillingDestination("https://example.com/about").matched,
      false,
    );
  });

  it("enforces explicit expectedCheckoutHost when provided", () => {
    assert.equal(
      matchesBillingDestination(
        "https://pay.acme.dev/session/1",
        "pay.acme.dev",
      ).matched,
      true,
    );
    assert.equal(
      matchesBillingDestination(
        "https://checkout.stripe.com/c/pay/cs_123",
        "checkout.paddle.com",
      ).matched,
      false,
    );
  });
});

describe("renderStatusBadgeSvg", () => {
  it("escapes XML special characters in labels", () => {
    const svg = renderStatusBadgeSvg(
      `Acme <Pro> & "Billing" 'App'`,
      "pass",
      100,
    );
    assert.ok(!svg.includes("<Pro>"));
    assert.ok(svg.includes("Acme &lt;Pro&gt; &amp; &quot;Billing&quot; &#39;App&#39;"));
    assert.ok(svg.includes("verified 100/100"));
    assert.ok(svg.includes("#059669"));
  });

  it("maps warn, fail, and pending states to expected colors and labels", () => {
    const warnSvg = renderStatusBadgeSvg("CheckoutGuard", "warn", 82);
    assert.ok(warnSvg.includes("#d97706"));
    assert.ok(warnSvg.includes("warn 82/100"));

    const failSvg = renderStatusBadgeSvg("CheckoutGuard", "fail", 45);
    assert.ok(failSvg.includes("#dc2626"));
    assert.ok(failSvg.includes("broken 45/100"));

    const pendingSvg = renderStatusBadgeSvg("CheckoutGuard", "pending", null);
    assert.ok(pendingSvg.includes("#64748b"));
    assert.ok(pendingSvg.includes(">pending<"));
  });
});
