import type { Page } from "playwright";

export type EmbeddedCheckoutProvider =
  | "stripe_embedded"
  | "lemonsqueezy_overlay"
  | "razorpay_modal";

export interface EmbeddedCheckoutDetectionResult {
  detected: boolean;
  provider: EmbeddedCheckoutProvider | null;
  selector: string | null;
}

export type AntiBotProvider = "turnstile" | "recaptcha";

export interface AntiBotChallengeDetectionResult {
  detected: boolean;
  provider: AntiBotProvider | null;
  selector: string | null;
}

const EMBEDDED_PROVIDER_RULES: ReadonlyArray<{
  provider: EmbeddedCheckoutProvider;
  selectors: readonly string[];
}> = [
  {
    provider: "stripe_embedded",
    selectors: [
      'iframe[src*="checkout.stripe.com"]',
      'iframe[src*="js.stripe.com"]',
      "[data-stripe-embedded]",
      "#stripe-embedded-checkout",
    ],
  },
  {
    provider: "lemonsqueezy_overlay",
    selectors: [
      'iframe[src*="lemonsqueezy.com"]',
      ".lemonsqueezy-overlay",
      "[data-lemonsqueezy-overlay]",
    ],
  },
  {
    provider: "razorpay_modal",
    selectors: [
      'iframe[src*="api.razorpay.com"]',
      'iframe[src*="checkout.razorpay.com"]',
      ".razorpay-container",
      "[data-razorpay-modal]",
    ],
  },
];

const ANTIBOT_RULES: ReadonlyArray<{
  provider: AntiBotProvider;
  selectors: readonly string[];
}> = [
  {
    provider: "turnstile",
    selectors: [".cf-turnstile", 'iframe[src*="challenges.cloudflare.com"]'],
  },
  {
    provider: "recaptcha",
    selectors: [".g-recaptcha", 'iframe[src*="recaptcha"]'],
  },
];

export async function detectEmbeddedCheckout(
  page: Page,
): Promise<EmbeddedCheckoutDetectionResult> {
  return page.evaluate((rules) => {
    const isVisibleElement = (el: Element): boolean => {
      let current: Element | null = el;
      while (current) {
        const style = window.getComputedStyle(current);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number.parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        current = current.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    };

    for (const rule of rules) {
      for (const selector of rule.selectors) {
        const matches = Array.from(document.querySelectorAll(selector));
        if (matches.some((el) => isVisibleElement(el))) {
          return {
            detected: true,
            provider: rule.provider,
            selector,
          };
        }
      }
    }

    return {
      detected: false,
      provider: null,
      selector: null,
    };
  }, EMBEDDED_PROVIDER_RULES.map((r) => ({
    provider: r.provider,
    selectors: [...r.selectors],
  })));
}

export async function detectAntiBotChallenge(
  page: Page,
): Promise<AntiBotChallengeDetectionResult> {
  return page.evaluate((rules) => {
    const isNotHidden = (el: Element): boolean => {
      let current: Element | null = el;
      while (current) {
        const style = window.getComputedStyle(current);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number.parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        current = current.parentElement;
      }
      return true;
    };

    for (const rule of rules) {
      for (const selector of rule.selectors) {
        const matches = Array.from(document.querySelectorAll(selector));
        if (matches.some((el) => isNotHidden(el))) {
          return {
            detected: true,
            provider: rule.provider,
            selector,
          };
        }
      }
    }

    return {
      detected: false,
      provider: null,
      selector: null,
    };
  }, ANTIBOT_RULES.map((r) => ({
    provider: r.provider,
    selectors: [...r.selectors],
  })));
}
