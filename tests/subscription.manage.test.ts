import { beforeEach, describe, expect, it, vi } from "vitest";
import { SubscriptionStatus } from "@prisma/client";

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY = "price_m";
  process.env.STRIPE_PRICE_MEMBER_BASIC_YEARLY = "price_y";
  process.env.STRIPE_PRICE_MEMBER_STANDARD_MONTHLY = "price_std";
  process.env.STRIPE_PRICE_MEMBER_PREMIUM_MONTHLY = "price_prem";
  process.env.STRIPE_PRICE_MEMBER_STANDARD_YEARLY = "price_std_y";
  process.env.STRIPE_PRICE_MEMBER_PREMIUM_YEARLY = "price_prem_y";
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
  stripeState,
  stripeSubscription,
} from "./helpers/billingMocks";
import { subscriptionsService } from "@/modules/user/subscriptions/subscriptions.service";
import { deriveSubscriptionState } from "@/modules/user/subscriptions/subscriptionLifecycle";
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

const updateParams = (call: number) =>
  stripeMock.subscriptions.update.mock.calls[call] as unknown as [
    string,
    Record<string, any>,
    { idempotencyKey?: string }?,
  ];

beforeEach(() => {
  resetBilling({ subscription: paidRow() });
  invalidateBillingSettings();
});

describe("changePlan()", () => {
  it("upgrades in place and invoices the difference immediately", async () => {
    putStripeSubscription(stripeSubscription());

    const result = await subscriptionsService.changePlan("u1", "MEMBER_PREMIUM_MONTHLY");

    const [id, params, options] = updateParams(0);
    expect(id).toBe("sub_1");
    expect(params).toMatchObject({
      items: [{ id: "si_1", price: "price_prem" }],
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
    });
    expect(options?.idempotencyKey).toMatch(/^plan_change_sub_1_price_m_price_prem_\d+$/);
    expect(result.change).toEqual({
      status: "applied",
      kind: "upgrade",
      proration: "invoiced_now",
      invoice: { amountDue: 29.99, currency: "EUR", creditBalance: 0 },
    });
    expect(billing.subscription).toMatchObject({
      planCode: "MEMBER_PREMIUM_MONTHLY",
      amount: 3999,
      stripeSubscriptionId: "sub_1",
      status: SubscriptionStatus.ACTIVE,
    });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(billing.audit.map((entry) => entry.action)).toContain("PLAN_CHANGE_REQUESTED");
  });

  it("downgrades within the same interval with a credit on the next invoice", async () => {
    billing.subscription = paidRow({ planCode: "MEMBER_PREMIUM_MONTHLY", stripePriceId: "price_prem" });
    putStripeSubscription(stripeSubscription({ price: "price_prem" }));

    const result = await subscriptionsService.changePlan("u1", "MEMBER_STANDARD_MONTHLY");

    expect(updateParams(0)[1].proration_behavior).toBe("create_prorations");
    expect(result.change).toEqual({
      status: "applied",
      kind: "downgrade",
      proration: "credited_next_invoice",
      invoice: null,
    });
    expect(billing.subscription!.planCode).toBe("MEMBER_STANDARD_MONTHLY");
  });

  describe("switching billing interval (monthly ↔ yearly)", () => {
    // Both plans cost the same per year, so price alone cannot say which way the switch goes.
    it("monthly → yearly is billed now and resets the billing date, not credited later", async () => {
      putStripeSubscription(stripeSubscription());

      const result = await subscriptionsService.changePlan("u1", "MEMBER_YEARLY");

      expect(updateParams(0)[1]).toMatchObject({
        items: [{ id: "si_1", price: "price_y" }],
        proration_behavior: "always_invoice",
        payment_behavior: "pending_if_incomplete",
      });
      expect(result.change).toEqual({
        status: "applied",
        kind: "interval_change",
        proration: "interval_change",
        invoice: { amountDue: 229.88, currency: "EUR", creditBalance: 0 },
      });
      expect(billing.subscription).toMatchObject({ planCode: "MEMBER_YEARLY", amount: 23988 });
      expect(billing.audit.at(-1)).toMatchObject({
        action: "PLAN_CHANGE_REQUESTED",
        details: { from: "MEMBER_MONTHLY", to: "MEMBER_YEARLY", kind: "interval_change", pending: false },
      });
    });

    it("yearly → monthly is billed now; unused yearly time beyond the charge stays as credit", async () => {
      billing.subscription = paidRow({
        plan: "YEARLY",
        planCode: "MEMBER_YEARLY",
        stripePriceId: "price_y",
        amount: 23988,
        billingCycle: "Yearly",
      });
      putStripeSubscription(stripeSubscription({ price: "price_y" }));

      const result = await subscriptionsService.changePlan("u1", "MEMBER_MONTHLY");

      expect(updateParams(0)[1].proration_behavior).toBe("always_invoice");
      expect(result.change).toEqual({
        status: "applied",
        kind: "interval_change",
        proration: "interval_change",
        invoice: { amountDue: 0, currency: "EUR", creditBalance: 99.95 },
      });
      expect(billing.subscription!.planCode).toBe("MEMBER_MONTHLY");
    });

    it("Premium monthly → yearly is also an interval change, not a downgrade", async () => {
      billing.subscription = paidRow({ planCode: "MEMBER_PREMIUM_MONTHLY", stripePriceId: "price_prem" });
      putStripeSubscription(stripeSubscription({ price: "price_prem" }));

      const result = await subscriptionsService.changePlan("u1", "MEMBER_YEARLY");

      expect(updateParams(0)[1].proration_behavior).toBe("always_invoice");
      expect(result.change).toMatchObject({ kind: "interval_change", proration: "interval_change" });
    });

    it("Standard monthly → Standard yearly moves the same subscription to the yearly Price", async () => {
      billing.subscription = paidRow({ planCode: "MEMBER_STANDARD_MONTHLY", stripePriceId: "price_std" });
      putStripeSubscription(stripeSubscription({ price: "price_std" }));

      const result = await subscriptionsService.changePlan("u1", "MEMBER_STANDARD_YEARLY");

      expect(updateParams(0)).toEqual([
        "sub_1",
        expect.objectContaining({ items: [{ id: "si_1", price: "price_std_y" }], proration_behavior: "always_invoice" }),
        expect.anything(),
      ]);
      expect(result.change).toMatchObject({ status: "applied", kind: "interval_change" });
      expect(billing.subscription).toMatchObject({ planCode: "MEMBER_STANDARD_YEARLY", amount: 35988 });
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("Premium yearly → Standard yearly is a downgrade credited to the next invoice", async () => {
      billing.subscription = paidRow({
        plan: "YEARLY",
        planCode: "MEMBER_PREMIUM_YEARLY",
        stripePriceId: "price_prem_y",
        amount: 47988,
        billingCycle: "Yearly",
      });
      putStripeSubscription(stripeSubscription({ price: "price_prem_y" }));

      const result = await subscriptionsService.changePlan("u1", "MEMBER_STANDARD_YEARLY");

      expect(updateParams(0)[1].proration_behavior).toBe("create_prorations");
      expect(result.change).toMatchObject({ kind: "downgrade", proration: "credited_next_invoice" });
      expect(billing.subscription!.planCode).toBe("MEMBER_STANDARD_YEARLY");
    });

    it("reports what Stripe did: no new invoice means no claim that anything was charged", async () => {
      const sub = putStripeSubscription(stripeSubscription());
      stripeMock.subscriptions.update.mockImplementationOnce(async (_id: string, params: { items: { price: string }[] }) => {
        sub.items.data[0].price = { id: params.items[0].price, unit_amount: 23988 } as never;
        return structuredClone(sub);
      });

      const result = await subscriptionsService.changePlan("u1", "MEMBER_YEARLY");

      expect(result.change).toEqual({
        status: "applied",
        kind: "interval_change",
        proration: null,
        invoice: null,
      });
    });

    it("waits for payment before the interval switch applies", async () => {
      const sub = putStripeSubscription(stripeSubscription());
      stripeMock.subscriptions.update.mockImplementationOnce(async () => ({
        ...structuredClone(sub),
        pending_update: { expires_at: nowSeconds() + 3600 },
        latest_invoice: { id: "in_pending", hosted_invoice_url: "https://invoice.stripe.test/in_pending" },
      }));

      const result = await subscriptionsService.changePlan("u1", "MEMBER_YEARLY");

      expect(result.change).toEqual({
        status: "payment_required",
        kind: "interval_change",
        invoiceUrl: "https://invoice.stripe.test/in_pending",
      });
      expect(billing.subscription!.planCode).toBe("MEMBER_MONTHLY");
    });
  });

  it("keeps the current plan when the upgrade payment needs action", async () => {
    const sub = putStripeSubscription(stripeSubscription());
    stripeMock.subscriptions.update.mockImplementationOnce(async () => ({
      ...structuredClone(sub),
      pending_update: { expires_at: nowSeconds() + 3600 },
      latest_invoice: { hosted_invoice_url: "https://invoice.stripe.test/in_1" },
    }));

    const result = await subscriptionsService.changePlan("u1", "MEMBER_PREMIUM_MONTHLY");

    expect(result.change).toEqual({
      status: "payment_required",
      kind: "upgrade",
      invoiceUrl: "https://invoice.stripe.test/in_1",
    });
    expect(billing.subscription!.planCode).toBe("MEMBER_MONTHLY");
    expect(deriveSubscriptionState(billing.subscription as never).isActive).toBe(true);
  });

  it("switching plan while cancellation is scheduled keeps one subscription and un-cancels it", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.CANCELLED, stripeStatus: "active" });
    putStripeSubscription(stripeSubscription({ cancelAtPeriodEnd: true }));

    await subscriptionsService.changePlan("u1", "MEMBER_STANDARD_MONTHLY");

    expect(stripeMock.subscriptions.update).toHaveBeenCalledTimes(2);
    expect(updateParams(1)[1]).toMatchObject({ cancel_at_period_end: false });
    expect(stripeState.subscriptions.size).toBe(1);
    expect(billing.subscription).toMatchObject({
      status: SubscriptionStatus.ACTIVE,
      planCode: "MEMBER_STANDARD_MONTHLY",
      stripeSubscriptionId: "sub_1",
    });
  });

  it("choosing the same plan while cancellation is scheduled resumes it", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.CANCELLED });
    putStripeSubscription(stripeSubscription({ cancelAtPeriodEnd: true }));

    const result = await subscriptionsService.changePlan("u1", "MEMBER_MONTHLY");

    expect(result.change).toEqual({ status: "resumed" });
    expect(billing.subscription!.status).toBe(SubscriptionStatus.ACTIVE);
  });

  it("rejects switching to the plan already active", async () => {
    putStripeSubscription(stripeSubscription());
    expect(await errorCode(subscriptionsService.changePlan("u1", "MEMBER_MONTHLY")))
      .toEqual({ status: 409, code: "SUBSCRIPTION_ALREADY_ACTIVE" });
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("requires an active paid subscription", async () => {
    resetBilling();
    expect(await errorCode(subscriptionsService.changePlan("u1", "MEMBER_PREMIUM_MONTHLY")))
      .toEqual({ status: 409, code: "NO_ACTIVE_SUBSCRIPTION" });
  });

  it("refuses when the Stripe subscription belongs to another customer", async () => {
    putStripeSubscription(stripeSubscription({ customer: "cus_other" }));
    expect(await errorCode(subscriptionsService.changePlan("u1", "MEMBER_PREMIUM_MONTHLY")))
      .toEqual({ status: 409, code: "SUBSCRIPTION_OUT_OF_SYNC" });
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("syncs and refuses when Stripe already ended the subscription", async () => {
    putStripeSubscription(stripeSubscription({ status: "canceled", endedAt: nowSeconds() - 60 }));
    expect(await errorCode(subscriptionsService.changePlan("u1", "MEMBER_PREMIUM_MONTHLY")))
      .toEqual({ status: 409, code: "SUBSCRIPTION_NOT_ACTIVE" });
    expect(billing.subscription!.status).toBe(SubscriptionStatus.EXPIRED);
  });
});

describe("resume()", () => {
  it("clears a scheduled cancellation", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.CANCELLED });
    putStripeSubscription(stripeSubscription({ cancelAtPeriodEnd: true }));

    const subscription = await subscriptionsService.resume("u1");

    expect(updateParams(0)[1]).toEqual({ cancel_at_period_end: false });
    expect(subscription.status).toBe(SubscriptionStatus.ACTIVE);
    expect(billing.audit.map((entry) => entry.action)).toContain("SUBSCRIPTION_RESUMED");
  });

  it("clears a cancel_at date set from the Stripe Dashboard", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.CANCELLED });
    putStripeSubscription(stripeSubscription({ cancelAt: nowSeconds() + 5 * 86_400 }));

    await subscriptionsService.resume("u1");
    expect(updateParams(0)[1]).toEqual({ cancel_at: "" });
  });

  it("has nothing to resume on an active subscription", async () => {
    expect(await errorCode(subscriptionsService.resume("u1")))
      .toEqual({ status: 409, code: "NOTHING_TO_RESUME" });
  });

  it("cannot resume a subscription Stripe has already ended", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.CANCELLED });
    putStripeSubscription(stripeSubscription({ status: "canceled", endedAt: nowSeconds() - 60 }));

    expect(await errorCode(subscriptionsService.resume("u1")))
      .toEqual({ status: 409, code: "SUBSCRIPTION_ENDED" });
    expect(billing.subscription!.status).toBe(SubscriptionStatus.EXPIRED);
  });
});

describe("cancel()", () => {
  it("cancels a paid subscription at period end and keeps access until then", async () => {
    const periodEnd = nowSeconds() + 15 * 86_400;
    putStripeSubscription(stripeSubscription({ periodEnd }));

    const subscription = await subscriptionsService.cancel("u1");

    expect(updateParams(0)[1]).toEqual({ cancel_at_period_end: true });
    expect(subscription.status).toBe(SubscriptionStatus.CANCELLED);
    expect((billing.subscription!.renewalDate as Date).getTime()).toBe(periodEnd * 1000);
    expect(deriveSubscriptionState(billing.subscription as never).isActive).toBe(true);
  });

  describe("past due", () => {
    const pastDueRow = () =>
      paidRow({ status: SubscriptionStatus.PAST_DUE, stripeStatus: "past_due" });

    it("schedules the cancellation and reports it while access stays withheld", async () => {
      billing.subscription = pastDueRow();
      putStripeSubscription(stripeSubscription({ status: "past_due" }));

      const subscription = await subscriptionsService.cancel("u1");

      expect(updateParams(0)[1]).toEqual({ cancel_at_period_end: true });
      expect(subscription).toMatchObject({
        status: SubscriptionStatus.PAST_DUE,
        isActive: false,
        cancelAtPeriodEnd: true,
      });
      expect(billing.subscription!.cancelAtPeriodEnd).toBe(true);
    });

    it("keeps reporting the scheduled cancellation on later reads", async () => {
      billing.subscription = pastDueRow();
      putStripeSubscription(stripeSubscription({ status: "past_due" }));
      await subscriptionsService.cancel("u1");

      const reloaded = await subscriptionsService.getMine("u1");

      expect(reloaded).toMatchObject({ status: SubscriptionStatus.PAST_DUE, cancelAtPeriodEnd: true });
    });

    it("does not call Stripe again for an already scheduled cancellation", async () => {
      billing.subscription = pastDueRow();
      putStripeSubscription(stripeSubscription({ status: "past_due" }));
      await subscriptionsService.cancel("u1");

      const again = await subscriptionsService.cancel("u1");

      expect(stripeMock.subscriptions.update).toHaveBeenCalledTimes(1);
      expect(again.cancelAtPeriodEnd).toBe(true);
    });

    it("keeps the existing past-due rules for resume, subscribe and change-plan", async () => {
      billing.subscription = pastDueRow();
      putStripeSubscription(stripeSubscription({ status: "past_due" }));
      await subscriptionsService.cancel("u1");

      expect(await errorCode(subscriptionsService.resume("u1")))
        .toEqual({ status: 409, code: "NOTHING_TO_RESUME" });
      expect(await errorCode(subscriptionsService.changePlan("u1", "MEMBER_YEARLY")))
        .toEqual({ status: 409, code: "PAYMENT_METHOD_UPDATE_REQUIRED" });
      expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
        .toEqual({ status: 409, code: "PAYMENT_METHOD_UPDATE_REQUIRED" });
    });
  });

  it("ends a local trial immediately without calling Stripe", async () => {
    resetBilling();
    const subscription = await subscriptionsService.cancel("u1");
    expect(billing.subscription!.status).toBe(SubscriptionStatus.CANCELLED);
    expect(subscription.isActive).toBe(false);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });
});

describe("confirmCheckout()", () => {
  const session = (overrides: Record<string, unknown> = {}) => ({
    id: "cs_1",
    mode: "subscription",
    status: "complete",
    metadata: { userId: "u1", planCode: "MEMBER_MONTHLY" },
    client_reference_id: "u1",
    customer: "cus_1",
    invoice: null,
    subscription: stripeSubscription(),
    ...overrides,
  });

  beforeEach(() => {
    resetBilling();
  });

  it("activates the subscription for the account that paid", async () => {
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce(session());
    const subscription = await subscriptionsService.confirmCheckout("u1", "cs_1");
    expect(subscription.status).toBe(SubscriptionStatus.ACTIVE);
    expect(billing.subscription!.planCode).toBe("MEMBER_MONTHLY");
  });

  it("rejects another user's session", async () => {
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce(
      session({ metadata: { userId: "u2" }, client_reference_id: "u2" }),
    );
    expect(await errorCode(subscriptionsService.confirmCheckout("u1", "cs_1")))
      .toEqual({ status: 403, code: "CHECKOUT_SESSION_NOT_OWNED" });
    expect(billing.subscription!.status).toBe(SubscriptionStatus.TRIAL);
  });

  it("rejects a session with no owner information", async () => {
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce(
      session({ metadata: {}, client_reference_id: null }),
    );
    expect(await errorCode(subscriptionsService.confirmCheckout("u1", "cs_1")))
      .toEqual({ status: 403, code: "CHECKOUT_SESSION_NOT_OWNED" });
  });

  it("rejects a session paid by a different Stripe customer", async () => {
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce(session({ customer: "cus_other" }));
    expect(await errorCode(subscriptionsService.confirmCheckout("u1", "cs_1")))
      .toEqual({ status: 403, code: "CHECKOUT_SESSION_NOT_OWNED" });
  });

  it("does not grant access for an unpaid (incomplete) first payment", async () => {
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce(
      session({ status: "open", subscription: stripeSubscription({ status: "incomplete" }) }),
    );
    const subscription = await subscriptionsService.confirmCheckout("u1", "cs_1");
    expect(subscription.status).toBe(SubscriptionStatus.TRIAL);
    expect(billing.subscription!.stripeSubscriptionId).toBeNull();
  });
});

describe("createBillingPortalSession()", () => {
  it("opens the portal for the account's own customer", async () => {
    const result = await subscriptionsService.createBillingPortalSession("u1");
    expect(result.url).toBe("https://billing.stripe.test/session");
    expect(stripeMock.billingPortal.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_1" }),
    );
  });

  it("needs a billing account", async () => {
    billing.subscription!.stripeCustomerId = null;
    expect(await errorCode(subscriptionsService.createBillingPortalSession("u1")))
      .toEqual({ status: 409, code: "NO_BILLING_ACCOUNT" });
  });
});

describe("reconcile()", () => {
  it("reports a duplicate live subscription without cancelling anything", async () => {
    putStripeSubscription(stripeSubscription());
    putStripeSubscription(
      stripeSubscription({ id: "sub_2", price: "price_y", created: nowSeconds() - 3600 }),
    );

    const result = await subscriptionsService.reconcile("u1", "admin1");

    expect(result.duplicates).toEqual(["sub_2"]);
    expect(billing.subscription!.stripeSubscriptionId).toBe("sub_1");
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    const actions = billing.audit.map((entry) => entry.action);
    expect(actions).toContain("DUPLICATE_STRIPE_SUBSCRIPTION");
    expect(actions).toContain("SUBSCRIPTION_RECONCILED");
  });

  it("links a paid subscription a missed webhook never recorded", async () => {
    resetBilling();
    putStripeSubscription(stripeSubscription({ id: "sub_missed" }));

    const result = await subscriptionsService.reconcile("u1");

    expect(result.changed).toBe(true);
    expect(billing.subscription).toMatchObject({
      stripeSubscriptionId: "sub_missed",
      status: SubscriptionStatus.ACTIVE,
    });
  });

  it("expires a row whose Stripe subscription was cancelled while webhooks were down", async () => {
    putStripeSubscription(
      stripeSubscription({ status: "canceled", endedAt: nowSeconds() - DAY / 1000 }),
    );
    await subscriptionsService.reconcile("u1");
    expect(billing.subscription!.status).toBe(SubscriptionStatus.EXPIRED);
  });
});
