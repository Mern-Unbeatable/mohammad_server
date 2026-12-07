import { beforeEach, describe, expect, it, vi } from "vitest";
import { Role, SubscriptionPlan, SubscriptionStatus } from "@prisma/client";

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY = "price_m";
  process.env.STRIPE_PRICE_MEMBER_BASIC_YEARLY = "price_y";
  process.env.STRIPE_PRICE_MEMBER_STANDARD_MONTHLY = "price_std";
  process.env.STRIPE_PRICE_MEMBER_PREMIUM_MONTHLY = "price_prem";
});

vi.mock("@/infrastructure/prisma", async () => ({
  prisma: (await import("./helpers/billingMocks")).prismaMock,
  onNotificationsCreated: vi.fn(),
}));
vi.mock("@/modules/user/subscriptions/stripeClient", async (importOriginal) => {
  const { stripeMock } = await import("./helpers/billingMocks");
  return { ...(await importOriginal<object>()), getStripe: () => stripeMock };
});
vi.mock("@/modules/payments/payments.sync", () => ({
  recordInvoiceById: vi.fn(async () => null),
  recordAdCheckoutSession: vi.fn(),
}));

import {
  billing,
  DAY,
  nowSeconds,
  paidRow,
  putStripeSubscription,
  resetBilling,
  stripeMock,
  stripeSubscription,
  subscriptionRow,
} from "./helpers/billingMocks";
import { subscriptionsService } from "@/modules/user/subscriptions/subscriptions.service";
import { invalidateBillingSettings } from "@/modules/entitlements/entitlementSettings";

const errorCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    const e = err as { statusCode: number; details?: { code?: string } };
    return { status: e.statusCode, code: e.details?.code };
  }
  throw new Error("expected the call to fail");
};

beforeEach(() => {
  resetBilling();
  invalidateBillingSettings();
});

describe("subscribe() — Checkout creation", () => {
  it("recreates a stale Stripe customer and still returns a Checkout URL", async () => {
    billing.subscription!.stripeCustomerId = "cus_stale";
    stripeMock.customers.retrieve.mockRejectedValueOnce(new Error("No such customer: 'cus_stale'"));

    const result = await subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY });

    expect(stripeMock.customers.create).toHaveBeenCalledTimes(1);
    expect(result.payment.checkoutUrl).toBe("https://checkout.stripe.test/cs_new");
    expect(billing.subscription!.stripeCustomerId).toBe("cus_new");
  });

  it("reuses the stored customer and tags the session with plan metadata", async () => {
    await subscriptionsService.subscribe("u1", { planCode: "MEMBER_STANDARD_MONTHLY" });

    expect(stripeMock.customers.create).not.toHaveBeenCalled();
    const [params, options] = stripeMock.checkout.sessions.create.mock.calls[0] as unknown as [
      Record<string, any>,
      { idempotencyKey: string },
    ];
    expect(params.customer).toBe("cus_1");
    expect(params.line_items).toEqual([{ price: "price_std", quantity: 1 }]);
    expect(params.client_reference_id).toBe("u1");
    expect(params.metadata).toMatchObject({
      userId: "u1",
      planCode: "MEMBER_STANDARD_MONTHLY",
      productFamily: "MEMBER",
      kind: "subscription",
    });
    expect(params.subscription_data.metadata).toEqual(params.metadata);
    expect(options.idempotencyKey).toMatch(/^checkout_u1_MEMBER_STANDARD_MONTHLY_\d+$/);
  });

  it("never grants access before Stripe confirms payment", async () => {
    await subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY });

    expect(billing.subscription!.status).toBe(SubscriptionStatus.TRIAL);
    expect(billing.subscription!.stripeSubscriptionId).toBeNull();
    expect(billing.subscription!.stripeCheckoutSessionId).toBe("cs_new");
  });

  it("returns the open Checkout for the same plan instead of creating another", async () => {
    billing.subscription!.stripeCheckoutSessionId = "cs_open";
    billing.subscription!.checkoutSessionExpiresAt = new Date(Date.now() + 10 * 60_000);
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce({
      id: "cs_open",
      status: "open",
      url: "https://checkout.stripe.test/cs_open",
      metadata: { planCode: "MEMBER_MONTHLY" },
    });

    const result = await subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY });

    expect(result.payment.sessionId).toBe("cs_open");
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("expires an open Checkout for a different plan before starting a new one", async () => {
    billing.subscription!.stripeCheckoutSessionId = "cs_open";
    billing.subscription!.checkoutSessionExpiresAt = new Date(Date.now() + 10 * 60_000);
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce({
      id: "cs_open",
      status: "open",
      url: "https://checkout.stripe.test/cs_open",
      metadata: { plan: SubscriptionPlan.MONTHLY },
    });

    const result = await subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.YEARLY });

    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_open");
    expect(result.payment.sessionId).toBe("cs_new");
  });

  it("rejects a second concurrent Checkout while a reservation is held", async () => {
    billing.subscription!.checkoutSessionExpiresAt = new Date(Date.now() + 10 * 60_000);

    expect(await errorCode(subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("releases the reservation when Stripe fails, so the user can retry", async () => {
    stripeMock.checkout.sessions.create.mockRejectedValueOnce(new Error("Stripe down"));

    await expect(
      subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY }),
    ).rejects.toThrow("Stripe down");
    expect(billing.subscription!.checkoutSessionExpiresAt).toBeNull();
  });
});

describe("subscribe() — plan validation", () => {
  it("rejects an unknown plan code", async () => {
    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "GOLD" })))
      .toEqual({ status: 404, code: undefined });
  });

  it("rejects a member plan for a supplier account", async () => {
    billing.user.role = Role.SUPPLIER;
    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 400, code: "PLAN_FAMILY_MISMATCH" });
  });

  it("rejects admin accounts", async () => {
    billing.user.role = Role.ADMIN;
    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 403, code: "SUBSCRIPTION_NOT_APPLICABLE" });
  });

  it("rejects a plan an admin has disabled for new purchases", async () => {
    billing.settings.set("subscription_plan_availability", { MEMBER_PREMIUM_MONTHLY: false });
    expect(
      await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_PREMIUM_MONTHLY" })),
    ).toEqual({ status: 400, code: "PLAN_UNAVAILABLE" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe("subscribe() — double-billing prevention", () => {
  it("refuses while the current subscription is cancelled but still paid up", async () => {
    billing.subscription = paidRow({
      status: SubscriptionStatus.CANCELLED,
      renewalDate: new Date(Date.now() + 10 * DAY),
    });

    expect(await errorCode(subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.YEARLY })))
      .toEqual({ status: 409, code: "SUBSCRIPTION_RESUME_AVAILABLE" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("refuses a second subscription to the same plan", async () => {
    billing.subscription = paidRow();
    expect(await errorCode(subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY })))
      .toEqual({ status: 409, code: "SUBSCRIPTION_ALREADY_ACTIVE" });
  });

  it("sends a plan switch to change-plan instead of a new Checkout", async () => {
    billing.subscription = paidRow();
    expect(
      await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_PREMIUM_MONTHLY" })),
    ).toEqual({ status: 409, code: "PLAN_CHANGE_REQUIRED" });
  });

  it("asks a past-due member to fix payment rather than subscribe again", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.PAST_DUE, stripeStatus: "past_due" });
    expect(await errorCode(subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY })))
      .toEqual({ status: 409, code: "PAYMENT_METHOD_UPDATE_REQUIRED" });
  });

  it("detects a live Stripe subscription that was never linked locally", async () => {
    // Webhook missed: the row still looks like a trial, but Stripe is billing.
    putStripeSubscription(
      stripeSubscription({ id: "sub_unlinked", cancelAt: nowSeconds() + 5 * 86_400 }),
    );

    expect(await errorCode(subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.YEARLY })))
      .toEqual({ status: 409, code: "SUBSCRIPTION_RESUME_AVAILABLE" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    // The missed state is repaired on the way and the reservation released.
    expect(billing.subscription!.stripeSubscriptionId).toBe("sub_unlinked");
    expect(billing.subscription!.status).toBe(SubscriptionStatus.CANCELLED);
    expect(billing.subscription!.checkoutSessionExpiresAt).toBeNull();
  });

  it("treats an unfinished first payment as a checkout in progress", async () => {
    putStripeSubscription(stripeSubscription({ id: "sub_incomplete", status: "incomplete" }));

    expect(await errorCode(subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(billing.subscription!.status).toBe(SubscriptionStatus.TRIAL);
  });

  it("allows resubscribing once the previous subscription has ended", async () => {
    billing.subscription = paidRow({
      status: SubscriptionStatus.EXPIRED,
      stripeStatus: "canceled",
      renewalDate: new Date(Date.now() - DAY),
    });
    putStripeSubscription(
      stripeSubscription({ status: "canceled", endedAt: nowSeconds() - 86_400 }),
    );

    const result = await subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY });
    expect(result.payment.sessionId).toBe("cs_new");
  });
});

describe("subscribe() — trial accounts", () => {
  it("lets an expired trial start a subscription", async () => {
    billing.subscription = subscriptionRow({ startDate: new Date(Date.now() - 200 * DAY) });
    const result = await subscriptionsService.subscribe("u1", { plan: SubscriptionPlan.MONTHLY });
    expect(result.payment.required).toBe(true);
  });
});
