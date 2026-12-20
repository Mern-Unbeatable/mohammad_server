import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { SubscriptionStatus } from "@prisma/client";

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
  nowSeconds,
  paidRow,
  prismaMock,
  putStripeSubscription,
  resetBilling,
  stripeSubscription,
  subscriptionRow,
} from "./helpers/billingMocks";
import {
  applyStripeSubscription,
  mapStripeLifecycle,
  processStripeEvent,
} from "@/modules/user/subscriptions/stripeSync";
import { deriveSubscriptionState } from "@/modules/user/subscriptions/subscriptionLifecycle";
import { recordInvoiceById } from "@/modules/payments/payments.sync";

const event = (type: string, object: unknown) =>
  ({ id: "evt_1", type, created: nowSeconds(), data: { object } }) as unknown as Stripe.Event;

const isActive = () => deriveSubscriptionState(billing.subscription as never).isActive;

beforeEach(() => resetBilling());

describe("mapStripeLifecycle", () => {
  const periodEnd = nowSeconds() + 20 * 86_400;

  it.each([
    ["active", SubscriptionStatus.ACTIVE],
    ["trialing", SubscriptionStatus.ACTIVE],
    ["past_due", SubscriptionStatus.PAST_DUE],
    ["canceled", SubscriptionStatus.EXPIRED],
    ["unpaid", SubscriptionStatus.EXPIRED],
    ["paused", SubscriptionStatus.EXPIRED],
  ] as const)("maps %s to %s", (status, expected) => {
    expect(mapStripeLifecycle(stripeSubscription({ status, periodEnd }))?.status).toBe(expected);
  });

  it.each(["incomplete", "incomplete_expired"] as const)(
    "leaves local state alone for %s",
    (status) => {
      expect(mapStripeLifecycle(stripeSubscription({ status }))).toBeNull();
    },
  );

  it("maps a scheduled cancellation to CANCELLED with access until period end", () => {
    const state = mapStripeLifecycle(stripeSubscription({ cancelAtPeriodEnd: true, periodEnd }));
    expect(state).toMatchObject({ status: SubscriptionStatus.CANCELLED, nextPayment: null });
    expect(state!.accessEndsAt!.getTime()).toBe(periodEnd * 1000);
  });

  it("uses cancel_at when the cancellation date is set explicitly", () => {
    const cancelAt = nowSeconds() + 3 * 86_400;
    const state = mapStripeLifecycle(stripeSubscription({ cancelAt, periodEnd }));
    expect(state!.accessEndsAt!.getTime()).toBe(cancelAt * 1000);
  });

  it("ends access when the subscription ended (immediate cancellation)", () => {
    const endedAt = nowSeconds() - 60;
    const state = mapStripeLifecycle(stripeSubscription({ status: "canceled", endedAt, periodEnd }));
    expect(state!.accessEndsAt!.getTime()).toBe(endedAt * 1000);
  });
});

describe("applyStripeSubscription", () => {
  it("activates a trial account on the first successful payment", async () => {
    await applyStripeSubscription(stripeSubscription({ price: "price_std" }), { userId: "u1" });
    expect(billing.subscription).toMatchObject({
      status: SubscriptionStatus.ACTIVE,
      planCode: "MEMBER_STANDARD_MONTHLY",
      productFamily: "MEMBER",
      amount: 2999,
      trialDaysLeft: 0,
      stripeSubscriptionId: "sub_1",
      stripeStatus: "active",
    });
  });

  it("mirrors Stripe billing but keeps Free trial when app access is detached", async () => {
    resetBilling({
      subscription: subscriptionRow({
        plan: "FREE",
        status: SubscriptionStatus.TRIAL,
        planCode: null,
        amount: 0,
        trialDaysLeft: 365,
        trialDaysTotal: 365,
        stripeSubscriptionId: "sub_1",
        stripePriceId: "price_prem",
        stripeStatus: "active",
        appAccessDetachedFromStripe: true,
      }),
    });
    putStripeSubscription(stripeSubscription({ price: "price_prem", status: "active" }));

    await applyStripeSubscription(stripeSubscription({ price: "price_prem", status: "active" }));

    expect(billing.subscription).toMatchObject({
      plan: "FREE",
      status: SubscriptionStatus.TRIAL,
      planCode: null,
      amount: 0,
      trialDaysLeft: 365,
      trialDaysTotal: 365,
      appAccessDetachedFromStripe: true,
      stripeSubscriptionId: "sub_1",
      stripePriceId: "price_prem",
      stripeStatus: "active",
    });
  });

  it("never touches a trial for an incomplete first payment", async () => {
    await applyStripeSubscription(stripeSubscription({ status: "incomplete" }), { userId: "u1" });
    expect(prismaMock.subscription.update).not.toHaveBeenCalled();
    expect(billing.subscription!.status).toBe(SubscriptionStatus.TRIAL);
    expect(isActive()).toBe(true);
  });

  it("unlinks an expired first attempt that older code had linked, keeping the trial", async () => {
    billing.subscription = subscriptionRow({ stripeSubscriptionId: "sub_1" });
    await applyStripeSubscription(stripeSubscription({ status: "incomplete_expired" }));
    expect(billing.subscription).toMatchObject({
      status: SubscriptionStatus.TRIAL,
      stripeSubscriptionId: null,
    });
  });

  it("records a renewal: new period end, still active", async () => {
    billing.subscription = paidRow();
    const periodEnd = nowSeconds() + 50 * 86_400;
    await applyStripeSubscription(stripeSubscription({ periodEnd }));
    expect((billing.subscription!.renewalDate as Date).getTime()).toBe(periodEnd * 1000);
    expect((billing.subscription!.nextPayment as Date).getTime()).toBe(periodEnd * 1000);
    expect(isActive()).toBe(true);
  });

  it("withholds access while a renewal payment is past due", async () => {
    billing.subscription = paidRow();
    await applyStripeSubscription(stripeSubscription({ status: "past_due" }));
    expect(billing.subscription!.status).toBe(SubscriptionStatus.PAST_DUE);
    expect(isActive()).toBe(false);
  });

  it("stores a cancellation scheduled on a past-due subscription", async () => {
    billing.subscription = paidRow();
    await applyStripeSubscription(stripeSubscription({ status: "past_due", cancelAtPeriodEnd: true }));
    expect(billing.subscription).toMatchObject({
      status: SubscriptionStatus.PAST_DUE,
      cancelAtPeriodEnd: true,
    });
    expect(deriveSubscriptionState(billing.subscription as never)).toMatchObject({
      isActive: false,
      cancelAtPeriodEnd: true,
    });
  });

  it("clears the stored cancellation when it is undone in Stripe", async () => {
    billing.subscription = paidRow({
      status: SubscriptionStatus.PAST_DUE,
      stripeStatus: "past_due",
      cancelAtPeriodEnd: true,
    });
    await applyStripeSubscription(stripeSubscription({ status: "past_due" }));
    expect(billing.subscription!.cancelAtPeriodEnd).toBe(false);
  });

  it("restores access when the past-due invoice is paid", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.PAST_DUE, stripeStatus: "past_due" });
    await applyStripeSubscription(stripeSubscription({ status: "active" }));
    expect(billing.subscription!.status).toBe(SubscriptionStatus.ACTIVE);
  });

  it("expires immediately on an immediate cancellation", async () => {
    billing.subscription = paidRow();
    await applyStripeSubscription(stripeSubscription({ status: "canceled", endedAt: nowSeconds() - 5 }));
    expect(billing.subscription!.status).toBe(SubscriptionStatus.EXPIRED);
    expect(isActive()).toBe(false);
  });

  it("ignores late events about a subscription the account replaced", async () => {
    billing.subscription = paidRow({ stripeSubscriptionId: "sub_new" });
    await applyStripeSubscription(
      stripeSubscription({ id: "sub_old", status: "canceled", endedAt: nowSeconds() - 5 }),
    );
    expect(prismaMock.subscription.update).not.toHaveBeenCalled();
    expect(billing.subscription).toMatchObject({
      stripeSubscriptionId: "sub_new",
      status: SubscriptionStatus.ACTIVE,
    });
  });

  it("flags a second live subscription instead of silently switching to it", async () => {
    billing.subscription = paidRow();
    putStripeSubscription(stripeSubscription());

    await applyStripeSubscription(stripeSubscription({ id: "sub_2", price: "price_y" }));

    expect(billing.subscription!.stripeSubscriptionId).toBe("sub_1");
    expect(billing.audit).toEqual([
      expect.objectContaining({ action: "DUPLICATE_STRIPE_SUBSCRIPTION", userId: "u1" }),
    ]);
  });

  it("adopts a new subscription once the linked one no longer exists in Stripe", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.EXPIRED });
    await applyStripeSubscription(stripeSubscription({ id: "sub_2", price: "price_y" }));
    expect(billing.subscription).toMatchObject({
      stripeSubscriptionId: "sub_2",
      planCode: "MEMBER_YEARLY",
      status: SubscriptionStatus.ACTIVE,
    });
  });

  it("refuses a subscription paid by a different Stripe customer", async () => {
    await applyStripeSubscription(stripeSubscription({ customer: "cus_other" }), { userId: "u1" });
    expect(prismaMock.subscription.update).not.toHaveBeenCalled();
    expect(billing.audit[0]).toMatchObject({ action: "STRIPE_CUSTOMER_MISMATCH" });
  });

  it("is idempotent when the same state is applied twice", async () => {
    billing.subscription = paidRow();
    const sub = stripeSubscription();
    await applyStripeSubscription(sub);
    const first = { ...billing.subscription, updatedAt: null };
    await applyStripeSubscription(sub);
    expect({ ...billing.subscription, updatedAt: null }).toEqual(first);
  });
});

describe("processStripeEvent", () => {
  it("applies Stripe's current state, not the (possibly stale) event payload", async () => {
    billing.subscription = paidRow();
    putStripeSubscription(stripeSubscription({ status: "active" }));

    // A delayed "past_due" event arrives after the invoice was already paid.
    await processStripeEvent(
      event("customer.subscription.updated", stripeSubscription({ status: "past_due" })),
    );

    expect(billing.subscription!.status).toBe(SubscriptionStatus.ACTIVE);
  });

  it("handles a deleted event for an already-removed subscription from its payload", async () => {
    billing.subscription = paidRow();
    await processStripeEvent(
      event(
        "customer.subscription.deleted",
        stripeSubscription({ status: "canceled", endedAt: nowSeconds() - 5 }),
      ),
    );
    expect(billing.subscription!.status).toBe(SubscriptionStatus.EXPIRED);
  });

  it("syncs the subscription and the payment ledger on invoice.paid", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.PAST_DUE });
    putStripeSubscription(stripeSubscription());

    await processStripeEvent(
      event("invoice.paid", {
        id: "in_1",
        parent: { subscription_details: { subscription: "sub_1" } },
      }),
    );

    expect(billing.subscription!.status).toBe(SubscriptionStatus.ACTIVE);
    expect(recordInvoiceById).toHaveBeenCalledWith("in_1");
  });

  it("activates from checkout.session.completed", async () => {
    putStripeSubscription(stripeSubscription());
    await processStripeEvent(
      event("checkout.session.completed", {
        id: "cs_1",
        mode: "subscription",
        subscription: "sub_1",
        metadata: { userId: "u1" },
      }),
    );
    expect(billing.subscription!.status).toBe(SubscriptionStatus.ACTIVE);
  });

  it("frees the checkout reservation when a session expires", async () => {
    billing.subscription = subscriptionRow({
      stripeCheckoutSessionId: "cs_1",
      checkoutSessionExpiresAt: new Date(Date.now() + 60_000),
    });
    await processStripeEvent(event("checkout.session.expired", { id: "cs_1", mode: "subscription" }));
    expect(billing.subscription!.checkoutSessionExpiresAt).toBeNull();
    expect(billing.subscription!.status).toBe(SubscriptionStatus.TRIAL);
  });
});
