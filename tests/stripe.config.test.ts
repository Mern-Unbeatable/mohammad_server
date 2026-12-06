import { beforeEach, describe, expect, it, vi } from "vitest";

const { envMock } = vi.hoisted(() => ({
  envMock: {
    isProduction: false,
    stripe: {
      secretKey: "",
      webhookSecret: "",
      priceMonthly: "",
      priceYearly: "",
      priceIds: {} as Record<string, string>,
      automaticTax: false,
    },
  },
}));

vi.mock("@/config/env", () => ({ env: envMock }));

import {
  assertBillingConfiguration,
  planForStripePriceId,
  planPriceId,
} from "@/modules/user/subscriptions/stripeClient";
import { findPlan } from "@/modules/user/subscriptions/planCatalogue";

beforeEach(() => {
  envMock.isProduction = true;
  envMock.stripe.secretKey = "sk_live_x";
  envMock.stripe.webhookSecret = "whsec_x";
  envMock.stripe.priceIds = { STRIPE_PRICE_MONTHLY: "price_m", STRIPE_PRICE_YEARLY: "price_y" };
});

describe("assertBillingConfiguration", () => {
  it("passes a complete production configuration", () => {
    expect(() => assertBillingConfiguration()).not.toThrow();
  });

  it("refuses to boot in production without a webhook secret", () => {
    envMock.stripe.webhookSecret = "";
    expect(() => assertBillingConfiguration()).toThrow(/STRIPE_WEBHOOK_SECRET/);
  });

  it("allows a missing webhook secret outside production", () => {
    envMock.isProduction = false;
    envMock.stripe.webhookSecret = "";
    expect(() => assertBillingConfiguration()).not.toThrow();
  });

  it("refuses two plans sharing one Stripe Price", () => {
    envMock.stripe.priceIds.STRIPE_PRICE_MEMBER_PREMIUM_MONTHLY = "price_m";
    expect(() => assertBillingConfiguration()).toThrow(/same Stripe Price/);
  });

  it("does nothing when Stripe is not configured", () => {
    envMock.stripe.secretKey = "";
    envMock.stripe.webhookSecret = "";
    expect(() => assertBillingConfiguration()).not.toThrow();
  });
});

describe("plan ↔ Stripe Price mapping", () => {
  it("keeps the existing monthly and yearly Price variables", () => {
    expect(planPriceId(findPlan("MEMBER_MONTHLY")!)).toBe("price_m");
    expect(planPriceId(findPlan("MEMBER_YEARLY")!)).toBe("price_y");
    expect(planForStripePriceId("price_y")?.code).toBe("MEMBER_YEARLY");
  });

  it("leaves unconfigured plans without a Price", () => {
    expect(planPriceId(findPlan("MEMBER_STANDARD_MONTHLY")!)).toBeNull();
    expect(planForStripePriceId("price_unknown")).toBeNull();
  });
});
