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
import { findPlan, SUBSCRIPTION_PLANS } from "@/modules/user/subscriptions/planCatalogue";

beforeEach(() => {
  envMock.isProduction = true;
  envMock.stripe.secretKey = "sk_live_x";
  envMock.stripe.webhookSecret = "whsec_x";
  envMock.stripe.priceIds = { STRIPE_PRICE_MEMBER_BASIC_MONTHLY: "price_m", STRIPE_PRICE_MEMBER_BASIC_YEARLY: "price_y" };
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

  it("maps each yearly tier plan to its own Price variable", () => {
    envMock.stripe.priceIds.STRIPE_PRICE_MEMBER_STANDARD_YEARLY = "price_std_y";
    envMock.stripe.priceIds.STRIPE_PRICE_MEMBER_PREMIUM_YEARLY = "price_prem_y";
    expect(planForStripePriceId("price_std_y")?.code).toBe("MEMBER_STANDARD_YEARLY");
    expect(planForStripePriceId("price_prem_y")?.code).toBe("MEMBER_PREMIUM_YEARLY");
  });
});

describe("member plan catalogue", () => {
  const member = SUBSCRIPTION_PLANS.filter((plan) => plan.family === "MEMBER");

  it.each(["BASIC", "STANDARD", "PREMIUM"] as const)("sells %s monthly and yearly, a year costing twelve months", (tier) => {
    const monthlyPlan = member.find((plan) => plan.tier === tier && plan.period === "month")!;
    const yearlyPlan = member.find((plan) => plan.tier === tier && plan.period === "year")!;
    expect(yearlyPlan.price).toBe(monthlyPlan.price * 12);
    expect([monthlyPlan.vat, yearlyPlan.vat]).toEqual(["EXCLUSIVE", "EXCLUSIVE"]);
  });

  it("prices the tiers as approved", () => {
    expect(member.map((plan) => [plan.code, plan.price])).toEqual([
      ["MEMBER_MONTHLY", 1999],
      ["MEMBER_YEARLY", 23988],
      ["MEMBER_STANDARD_MONTHLY", 2999],
      ["MEMBER_STANDARD_YEARLY", 35988],
      ["MEMBER_PREMIUM_MONTHLY", 3999],
      ["MEMBER_PREMIUM_YEARLY", 47988],
    ]);
  });

  it("gives every plan its own code, id and Price variable", () => {
    for (const field of ["code", "id", "priceEnvKey"] as const) {
      expect(new Set(SUBSCRIPTION_PLANS.map((plan) => plan[field])).size).toBe(SUBSCRIPTION_PLANS.length);
    }
  });
});
