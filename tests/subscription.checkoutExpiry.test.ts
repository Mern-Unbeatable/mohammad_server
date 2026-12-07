import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { SubscriptionStatus } from "@prisma/client";

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY = "price_m";
  process.env.STRIPE_PRICE_MEMBER_BASIC_YEARLY = "price_y";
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
  putStripeSubscription,
  resetBilling,
  stripeMock,
  stripeSubscription,
  subscriptionRow,
} from "./helpers/billingMocks";
import { subscriptionsService } from "@/modules/user/subscriptions/subscriptions.service";
import { applyStripeSubscription, processStripeEvent } from "@/modules/user/subscriptions/stripeSync";
import { invalidateBillingSettings } from "@/modules/entitlements/entitlementSettings";

type FakeSession = { id: string; status: "open" | "expired" | "complete"; url: string | null; metadata: Record<string, string> };

/** Checkout sessions as Stripe sees them. */
const sessions = new Map<string, FakeSession>();

const putSession = (id: string, status: FakeSession["status"], planCode = "MEMBER_MONTHLY") => {
  sessions.set(id, { id, status, url: `https://checkout.stripe.test/${id}`, metadata: { planCode } });
};

const missing = () => Object.assign(new Error("No such checkout.session"), { code: "resource_missing" });

const lapsed = () => new Date(Date.now() - 60_000);
const live = () => new Date(Date.now() + 10 * 60_000);

const event = (type: string, object: unknown) =>
  ({ id: `evt_${type}`, type, created: nowSeconds(), data: { object } }) as unknown as Stripe.Event;

const errorCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    const e = err as { statusCode: number; details?: { code?: string } };
    return { status: e.statusCode, code: e.details?.code };
  }
  throw new Error("expected the call to fail");
};

const createParams = (call = 0) =>
  stripeMock.checkout.sessions.create.mock.calls[call] as unknown as [
    { expires_at: number },
    { idempotencyKey: string },
  ];

beforeEach(() => {
  resetBilling();
  invalidateBillingSettings();
  sessions.clear();
  stripeMock.checkout.sessions.retrieve.mockImplementation(async (id: string) => {
    const session = sessions.get(id);
    if (!session) throw missing();
    return { ...session };
  });
  stripeMock.checkout.sessions.expire.mockImplementation(async (id: string) => {
    const session = sessions.get(id);
    if (!session) throw missing();
    if (session.status !== "open") throw new Error(`Session ${id} is not open`);
    session.status = "expired";
    return { ...session };
  });
});

describe("Checkout session expiry is aligned with the reservation", () => {
  it("creates the Stripe session with expires_at equal to the local reservation expiry", async () => {
    const before = nowSeconds();
    await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });

    const [params] = createParams();
    const reservedUntil = billing.subscription!.checkoutSessionExpiresAt as Date;
    expect(params.expires_at * 1000 - reservedUntil.getTime()).toBeGreaterThanOrEqual(0);
    expect(params.expires_at * 1000 - reservedUntil.getTime()).toBeLessThan(1000);
    // Stripe rejects expires_at under 30 minutes after creation; keep a margin.
    expect(params.expires_at - before).toBeGreaterThanOrEqual(31 * 60);
    expect(params.expires_at - before).toBeLessThanOrEqual(33 * 60);
  });
});

describe("Lapsed reservation recovery", () => {
  it("expires the old session that is still open in Stripe before opening a new one", async () => {
    putSession("cs_old", "open");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });

    const result = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });

    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
    expect(sessions.get("cs_old")!.status).toBe("expired");
    expect(result.payment.sessionId).toBe("cs_new");
    expect(billing.subscription!.stripeCheckoutSessionId).toBe("cs_new");
    expect(stripeMock.checkout.sessions.expire.mock.invocationCallOrder[0]).toBeLessThan(
      stripeMock.checkout.sessions.create.mock.invocationCallOrder[0],
    );
  });

  it("does not try to expire a session Stripe already expired", async () => {
    putSession("cs_old", "expired");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });

    const result = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });

    expect(stripeMock.checkout.sessions.expire).not.toHaveBeenCalled();
    expect(result.payment.sessionId).toBe("cs_new");
  });

  it("starts a new session when the stored one is unknown to this Stripe account", async () => {
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_rotated_key", checkoutSessionExpiresAt: lapsed() });

    const result = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });

    expect(result.payment.sessionId).toBe("cs_new");
  });

  it("refuses to open a second session while the old one cannot be closed, then recovers on retry", async () => {
    putSession("cs_old", "open");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });
    stripeMock.checkout.sessions.expire.mockRejectedValueOnce(new Error("Stripe unavailable"));

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    // The window is released and the old session kept on record for the retry.
    expect(billing.subscription).toMatchObject({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: null });

    const retry = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    expect(sessions.get("cs_old")!.status).toBe("expired");
    expect(retry.payment.sessionId).toBe("cs_new");
  });

  it("refuses when the old session cannot be read at all (it may still be payable)", async () => {
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });
    stripeMock.checkout.sessions.retrieve.mockRejectedValue(new Error("Network error"));

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(billing.subscription!.stripeCheckoutSessionId).toBe("cs_old");
  });

  it("treats a lapsed reservation whose old session was paid as paid, not as a new checkout", async () => {
    // The user paid the old tab; the webhook has not arrived yet.
    putSession("cs_old", "complete");
    putStripeSubscription(stripeSubscription({ id: "sub_paid" }));
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "SUBSCRIPTION_ALREADY_ACTIVE" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(billing.subscription).toMatchObject({
      stripeSubscriptionId: "sub_paid",
      status: SubscriptionStatus.ACTIVE,
      checkoutSessionExpiresAt: null,
    });
  });

  it("handles a payment completing while the old session is being expired", async () => {
    putSession("cs_old", "open");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });
    stripeMock.checkout.sessions.expire.mockImplementationOnce(async () => {
      sessions.get("cs_old")!.status = "complete";
      putStripeSubscription(stripeSubscription({ id: "sub_paid" }));
      throw new Error("Only open sessions can be expired");
    });

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "SUBSCRIPTION_ALREADY_ACTIVE" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(billing.subscription!.stripeSubscriptionId).toBe("sub_paid");
  });
});

describe("Repeated and concurrent checkout requests", () => {
  it("returns the same open session on a repeated click", async () => {
    const first = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    putSession("cs_new", "open");

    const second = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });

    expect(second.payment.sessionId).toBe(first.payment.sessionId);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("does not hand back an open session once a paid subscription exists elsewhere, and closes it", async () => {
    await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    putSession("cs_new", "open");
    // Paid outside this checkout (another session or the Stripe dashboard); no webhook yet.
    putStripeSubscription(stripeSubscription({ id: "sub_elsewhere" }));

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "SUBSCRIPTION_ALREADY_ACTIVE" });
    expect(sessions.get("cs_new")!.status).toBe("expired");
    expect(billing.subscription).toMatchObject({ stripeSubscriptionId: "sub_elsewhere", status: SubscriptionStatus.ACTIVE });
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("still reuses the open session while its own subscription is mid-payment (incomplete)", async () => {
    const first = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    putSession("cs_new", "open");
    putStripeSubscription(stripeSubscription({ id: "sub_3ds", status: "incomplete" }));

    const second = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });

    expect(second.payment.sessionId).toBe(first.payment.sessionId);
    expect(sessions.get("cs_new")!.status).toBe("open");
  });

  it("refuses to reuse when Stripe cannot be checked for a live subscription", async () => {
    await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    putSession("cs_new", "open");
    stripeMock.subscriptions.list.mockRejectedValueOnce(new Error("Stripe unavailable"));

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("lets exactly one of two simultaneous requests create a session", async () => {
    const results = await Promise.allSettled([
      subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" }),
      subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as { details?: { code?: string } }).details?.code).toBe("CHECKOUT_IN_PROGRESS");
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("lets exactly one simultaneous request replace a lapsed session", async () => {
    putSession("cs_old", "open");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });

    const results = await Promise.allSettled([
      subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" }),
      subscriptionsService.subscribe("u1", { planCode: "MEMBER_YEARLY" }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    expect(sessions.get("cs_old")!.status).toBe("expired");
  });

  it("reports a creation in flight (live reservation, no session yet) as in progress", async () => {
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: null, checkoutSessionExpiresAt: live() });

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("closes the new session if the reservation was lost before it could be recorded", async () => {
    stripeMock.checkout.sessions.create.mockImplementationOnce(async () => {
      billing.subscription!.checkoutSessionExpiresAt = null;
      putSession("cs_lost", "open");
      return { id: "cs_lost", url: "https://checkout.stripe.test/cs_lost", status: "open" };
    });

    expect(await errorCode(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })))
      .toEqual({ status: 409, code: "CHECKOUT_IN_PROGRESS" });
    expect(sessions.get("cs_lost")!.status).toBe("expired");
    expect(billing.subscription!.stripeCheckoutSessionId).toBeNull();
  });
});

describe("Stripe session creation failures", () => {
  it("releases the window and keeps the previous session on record, so a retry works", async () => {
    putSession("cs_old", "expired");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });
    stripeMock.checkout.sessions.create.mockRejectedValueOnce(new Error("Stripe down"));

    await expect(subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" })).rejects.toThrow("Stripe down");
    expect(billing.subscription).toMatchObject({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: null });

    const retry = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    expect(retry.payment.sessionId).toBe("cs_new");
    // Each reservation gets its own idempotency key, so the retry is a real new request.
    expect(createParams(0)[1].idempotencyKey).not.toBe(createParams(1)[1].idempotencyKey);
  });
});

describe("Late, duplicate and out-of-order webhooks", () => {
  it("never links a late payment over a valid existing subscription; flags it for review", async () => {
    billing.subscription = paidRow();
    putStripeSubscription(stripeSubscription({ id: "sub_1" }));
    putStripeSubscription(stripeSubscription({ id: "sub_late", price: "price_y" }));

    await processStripeEvent(
      event("checkout.session.completed", {
        id: "cs_old",
        mode: "subscription",
        subscription: "sub_late",
        metadata: { userId: "u1" },
      }),
    );

    expect(billing.subscription).toMatchObject({ stripeSubscriptionId: "sub_1", planCode: "MEMBER_MONTHLY" });
    expect(billing.audit).toEqual([
      expect.objectContaining({
        action: "DUPLICATE_STRIPE_SUBSCRIPTION",
        details: expect.objectContaining({ current: "sub_1", duplicate: "sub_late" }),
      }),
    ]);
    // No automatic cancellation or refund.
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("keeps the existing link when the late payment's events are delivered again or out of order", async () => {
    billing.subscription = paidRow();
    putStripeSubscription(stripeSubscription({ id: "sub_1" }));
    putStripeSubscription(stripeSubscription({ id: "sub_late", price: "price_y" }));

    await processStripeEvent(
      event("invoice.paid", { id: "in_late", parent: { subscription_details: { subscription: "sub_late" } } }),
    );
    await processStripeEvent(event("customer.subscription.created", stripeSubscription({ id: "sub_late" })));
    await processStripeEvent(event("customer.subscription.created", stripeSubscription({ id: "sub_late" })));

    expect(billing.subscription!.stripeSubscriptionId).toBe("sub_1");
    expect(billing.audit.every((entry) => entry.action === "DUPLICATE_STRIPE_SUBSCRIPTION")).toBe(true);
    expect(billing.audit.length).toBeGreaterThan(0);
  });

  it("links exactly one of two first payments processed at the same time and flags the other", async () => {
    putStripeSubscription(stripeSubscription({ id: "sub_a" }));
    putStripeSubscription(stripeSubscription({ id: "sub_b", price: "price_y" }));

    await Promise.all([
      applyStripeSubscription(stripeSubscription({ id: "sub_a" })),
      applyStripeSubscription(stripeSubscription({ id: "sub_b", price: "price_y" })),
    ]);

    expect(billing.subscription!.stripeSubscriptionId).toBe("sub_a");
    expect(billing.audit).toEqual([
      expect.objectContaining({
        action: "DUPLICATE_STRIPE_SUBSCRIPTION",
        details: expect.objectContaining({ current: "sub_a", duplicate: "sub_b" }),
      }),
    ]);
  });

  it("ignores a late expiry event for the replaced session", async () => {
    putSession("cs_old", "open");
    billing.subscription = subscriptionRow({ stripeCheckoutSessionId: "cs_old", checkoutSessionExpiresAt: lapsed() });
    await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    const reservedUntil = billing.subscription!.checkoutSessionExpiresAt;

    await processStripeEvent(event("checkout.session.expired", { id: "cs_old", mode: "subscription" }));

    expect(billing.subscription).toMatchObject({ stripeCheckoutSessionId: "cs_new", checkoutSessionExpiresAt: reservedUntil });
  });

  it("frees the window when the current session expires, so the user can start again", async () => {
    await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    sessions.set("cs_new", { id: "cs_new", status: "expired", url: null, metadata: { planCode: "MEMBER_MONTHLY" } });

    await processStripeEvent(event("checkout.session.expired", { id: "cs_new", mode: "subscription" }));
    expect(billing.subscription!.checkoutSessionExpiresAt).toBeNull();

    stripeMock.checkout.sessions.create.mockResolvedValueOnce({
      id: "cs_second",
      url: "https://checkout.stripe.test/cs_second",
      status: "open",
    });
    const retry = await subscriptionsService.subscribe("u1", { planCode: "MEMBER_MONTHLY" });
    expect(retry.payment.sessionId).toBe("cs_second");
  });
});
