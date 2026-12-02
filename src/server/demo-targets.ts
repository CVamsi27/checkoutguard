import { Hono } from "hono";

const SHARED_STYLES = `
  :root {
    color-scheme: light;
    --bg: #f8fafc;
    --card: #ffffff;
    --ink: #0f172a;
    --muted: #475569;
    --border: #e2e8f0;
    --accent: #0f766e;
    --accent-hover: #115e59;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--ink);
    line-height: 1.5;
  }
  .shell {
    max-width: 920px;
    margin: 0 auto;
    padding: 40px 20px 80px;
  }
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 36px;
  }
  .brand {
    font-weight: 700;
    font-size: 18px;
    letter-spacing: -0.02em;
  }
  .pill {
    font-size: 12px;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 999px;
    background: #ccfbf1;
    color: #0f766e;
  }
  .hero {
    text-align: center;
    margin-bottom: 32px;
  }
  .hero h1 {
    font-size: clamp(28px, 4vw, 40px);
    line-height: 1.15;
    margin: 0 0 12px;
    letter-spacing: -0.03em;
  }
  .hero p {
    color: var(--muted);
    margin: 0 auto;
    max-width: 560px;
  }
  .card {
    max-width: 420px;
    margin: 0 auto;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px;
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
  }
  .plan-name {
    font-size: 14px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--accent);
  }
  .price-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 12px 0 16px;
  }
  .price {
    font-size: 38px;
    font-weight: 800;
    letter-spacing: -0.03em;
  }
  .features {
    list-style: none;
    padding: 0;
    margin: 0 0 24px;
    color: var(--muted);
    font-size: 14px;
  }
  .features li {
    padding: 6px 0;
    border-bottom: 1px solid #f1f5f9;
  }
  .cta-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    padding: 13px 18px;
    border-radius: 10px;
    background: var(--accent);
    color: #ffffff;
    font-weight: 600;
    font-size: 15px;
    text-decoration: none;
    transition: background 150ms ease;
  }
  .cta-button:hover {
    background: var(--accent-hover);
  }
`;

function renderEmbeddedDemoHtml(opts: {
  title: string;
  providerName: string;
  overlayId?: string;
  overlayClass?: string;
  dataAttr: string;
  iframeTitle: string;
}): string {
  const idAttr = opts.overlayId ? `overlay.id = ${JSON.stringify(opts.overlayId)};` : "";
  const clsAttr = opts.overlayClass
    ? `overlay.className = "embedded-overlay " + ${JSON.stringify(opts.overlayClass)};`
    : `overlay.className = "embedded-overlay";`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${opts.title}</title>
  <link rel="icon" href="data:," />
  <style>
    ${SHARED_STYLES}
    .cta-button { border: 0; cursor: pointer; }
    .embedded-overlay {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.72);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      z-index: 9999;
    }
    .embedded-modal {
      width: 100%;
      max-width: 440px;
      background: #ffffff;
      border-radius: 14px;
      overflow: hidden;
      border: 1px solid #cbd5e1;
      box-shadow: 0 24px 48px rgba(15, 23, 42, 0.28);
    }
    .embedded-modal iframe {
      display: block;
      width: 100%;
      height: 280px;
      border: 0;
    }
  </style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand">PulseMetrics Cloud</div>
      <span class="pill">${opts.providerName}</span>
    </header>
    <section class="hero">
      <h1>Simple pricing that scales with your team</h1>
      <p>Embedded checkout modal demo (${opts.providerName}) — mounts locally on CTA click with zero external network dependencies.</p>
    </section>
    <section class="card" aria-label="Pro Plan">
      <div class="plan-name">Pro Plan</div>
      <div class="price-row">
        <span class="price">$19/mo</span>
        <span>billed monthly</span>
      </div>
      <ul class="features">
        <li>100,000 tracked events / month</li>
        <li>Unlimited team seats &amp; dashboards</li>
        <li>${opts.providerName} checkout flow</li>
      </ul>
      <button type="button" class="cta-button" id="embedded-cta-btn">Start Pro Checkout</button>
    </section>
  </main>

  <script>
    (function () {
      var btn = document.getElementById("embedded-cta-btn");
      btn.addEventListener("click", function () {
        if (document.querySelector('[${opts.dataAttr}]')) return;
        var overlay = document.createElement("div");
        ${idAttr}
        ${clsAttr}
        overlay.setAttribute(${JSON.stringify(opts.dataAttr)}, "true");
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-label", ${JSON.stringify(opts.providerName)});

        var modal = document.createElement("div");
        modal.className = "embedded-modal";

        var frame = document.createElement("iframe");
        frame.title = ${JSON.stringify(opts.iframeTitle)};
        frame.srcdoc = "<!doctype html><html><body style='font-family:sans-serif;padding:24px;margin:0;'><h3>" + ${JSON.stringify(opts.providerName)} + "</h3><p>Pro Plan — $19/mo ready for payment confirmation.</p></body></html>";

        modal.appendChild(frame);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
      });
    })();
  </script>
</body>
</html>`;
}

export function createDemoRoutes(): Hono {
  const demo = new Hono();

  demo.get("/healthy-saas", (c) => {
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PulseMetrics Cloud — Pro Pricing</title>
  <link rel="icon" href="data:," />
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand">PulseMetrics Cloud</div>
      <span class="pill">99.99% Uptime</span>
    </header>
    <section class="hero">
      <h1>Simple pricing that scales with your team</h1>
      <p>Real-time product analytics, session funnels, and instant Slack alerts with zero setup overhead.</p>
    </section>
    <section class="card" aria-label="Pro Plan">
      <div class="plan-name">Pro Plan</div>
      <div class="price-row">
        <span class="price">$19/mo</span>
        <span>billed monthly</span>
      </div>
      <ul class="features">
        <li>100,000 tracked events / month</li>
        <li>Unlimited team seats &amp; dashboards</li>
        <li>Instant Stripe billing portal</li>
      </ul>
      <a class="cta-button" href="/demo/checkout?plan=pro">Start Pro Checkout</a>
    </section>
  </main>
</body>
</html>`;
    return c.html(html, 200);
  });

  demo.get("/checkout", (c) => {
    const plan = c.req.query("plan") ?? "pro";
    const safePlan = plan.replace(/[^a-zA-Z0-9_-]/g, "") || "pro";
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Simulated Checkout — PulseMetrics</title>
  <link rel="icon" href="data:," />
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="shell">
    <section class="card">
      <div class="plan-name">Test Billing Handoff</div>
      <h1 style="font-size: 22px; margin: 10px 0;">Checkout Session Ready — $19/mo</h1>
      <p style="color: var(--muted); font-size: 14px;">
        Selected plan: <strong>${safePlan}</strong>. Hosted checkout handshake succeeded with HTTP 200.
      </p>
      <a class="cta-button" href="/demo/healthy-saas" style="margin-top: 16px; background: #1e293b;">Back to Pricing</a>
    </section>
  </main>
</body>
</html>`;
    return c.html(html, 200);
  });

  demo.get("/broken-saas", (c) => {
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PulseMetrics Cloud — Pro Pricing (Broken Demo)</title>
  <link rel="icon" href="data:," />
  <style>
    ${SHARED_STYLES}
    #mobile-promo-overlay {
      position: fixed;
      bottom: 16px;
      right: 16px;
      width: 300px;
      background: #0f172a;
      color: #f8fafc;
      padding: 16px;
      border-radius: 12px;
      box-shadow: 0 12px 30px rgba(15, 23, 42, 0.25);
      z-index: 50;
      font-size: 13px;
    }
    #mobile-promo-overlay strong {
      display: block;
      margin-bottom: 6px;
      font-size: 14px;
    }
    .cookie-actions {
      display: flex;
      gap: 8px;
      margin-top: 10px;
    }
    .cookie-btn {
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid #334155;
      background: #1e293b;
      color: #f8fafc;
      font-size: 12px;
      cursor: pointer;
    }
    @media (max-width: 480px) {
      #mobile-promo-overlay {
        inset: 0;
        width: 100%;
        height: 100%;
        border-radius: 0;
        background: rgba(15, 23, 42, 0.92);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        text-align: center;
        padding: 28px;
        z-index: 9999;
      }
    }
  </style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand">PulseMetrics Cloud</div>
      <span class="pill" style="background: #fee2e2; color: #b91c1c;">Degraded Demo</span>
    </header>
    <section class="hero">
      <h1>Simple pricing that scales with your team</h1>
      <p>Simulated broken revenue path: console error, 500 config fetch, mobile overlay occlusion, and broken checkout.</p>
    </section>
    <section class="card" aria-label="Pro Plan">
      <div class="plan-name">Pro Plan</div>
      <div class="price-row">
        <span class="price">$19/mo</span>
        <span>billed monthly</span>
      </div>
      <ul class="features">
        <li>100,000 tracked events / month</li>
        <li>Unlimited team seats &amp; dashboards</li>
        <li>Instant Stripe billing portal</li>
      </ul>
      <a class="cta-button" href="/demo/broken-checkout">Start Pro Checkout</a>
    </section>
  </main>

  <aside id="mobile-promo-overlay" role="dialog" aria-label="Cookie and Promo Notice">
    <div>
      <strong>Spring Promo &amp; Cookie Consent</strong>
      <span>Accept telemetry cookies to unlock 20% off your annual subscription.</span>
      <div class="cookie-actions">
        <button type="button" class="cookie-btn">Accept All</button>
      </div>
    </div>
  </aside>

  <script>
    console.error("Stripe.js failed to initialize: missing publishable key");
    fetch("/demo/api/pricing-config")
      .then(function (res) {
        if (!res.ok) {
          return res.text();
        }
        return null;
      })
      .catch(function () {});
  </script>
</body>
</html>`;
    return c.html(html, 200);
  });

  demo.get("/api/pricing-config", (c) => {
    return c.json(
      {
        error: "Upstream pricing config service failed",
        code: "PRICING_CONFIG_UNAVAILABLE",
      },
      500,
    );
  });

  demo.get("/broken-checkout", (c) => {
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>500 Internal Server Error</title>
  <link rel="icon" href="data:," />
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="shell">
    <section class="card" style="border-color: #fecaca;">
      <div class="plan-name" style="color: #dc2626;">HTTP 500</div>
      <h1 style="font-size: 22px; margin: 10px 0;">500 Internal Server Error</h1>
      <p style="color: var(--muted); font-size: 14px;">
        Checkout session creation failed because the Stripe publishable key is not configured.
      </p>
    </section>
  </main>
</body>
</html>`;
    return c.html(html, 500);
  });

  demo.get("/embedded-stripe", (c) => {
    return c.html(
      renderEmbeddedDemoHtml({
        title: "PulseMetrics Cloud — Stripe Embedded Checkout Demo",
        providerName: "Stripe Embedded Checkout",
        overlayId: "stripe-embedded-checkout",
        dataAttr: "data-stripe-embedded",
        iframeTitle: "Stripe Embedded Checkout",
      }),
      200,
    );
  });

  demo.get("/embedded-lemonsqueezy", (c) => {
    return c.html(
      renderEmbeddedDemoHtml({
        title: "PulseMetrics Cloud — LemonSqueezy Overlay Demo",
        providerName: "LemonSqueezy Overlay",
        overlayClass: "lemonsqueezy-overlay",
        dataAttr: "data-lemonsqueezy-overlay",
        iframeTitle: "LemonSqueezy Overlay Checkout",
      }),
      200,
    );
  });

  demo.get("/embedded-razorpay", (c) => {
    return c.html(
      renderEmbeddedDemoHtml({
        title: "PulseMetrics Cloud — Razorpay Modal Demo",
        providerName: "Razorpay Checkout Modal",
        overlayClass: "razorpay-container",
        dataAttr: "data-razorpay-modal",
        iframeTitle: "Razorpay Checkout Modal",
      }),
      200,
    );
  });

  demo.get("/antibot-saas", (c) => {
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Security Verification — Cloudflare Turnstile Demo</title>
  <link rel="icon" href="data:," />
  <style>
    ${SHARED_STYLES}
    .cf-turnstile {
      margin-top: 16px;
      padding: 16px;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      background: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 65px;
      font-size: 13px;
      font-weight: 600;
      color: #0f172a;
    }
  </style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand">PulseMetrics Cloud</div>
      <span class="pill" style="background: #fef3c7; color: #92400e;">Anti-Bot Gate</span>
    </header>
    <section class="card" aria-label="Security Challenge">
      <div class="plan-name" style="color: #d97706;">Security Verification</div>
      <h1 style="font-size: 22px; margin: 10px 0;">Checking your browser before continuing</h1>
      <p style="color: var(--muted); font-size: 14px;">
        Please complete the verification challenge to view pricing and checkout.
      </p>
      <div class="cf-turnstile" data-sitekey="demo-turnstile-sitekey" role="region" aria-label="Cloudflare Turnstile Challenge">
        <span>Verify you are human</span>
        <span style="font-size: 11px; color: #64748b;">Turnstile</span>
      </div>
    </section>
  </main>
</body>
</html>`;
    return c.html(html, 200);
  });

  return demo;
}
