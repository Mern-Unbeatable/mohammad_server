import type Stripe from "stripe";
import {
  Role,
  Subscription,
  SubscriptionPlan,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { env } from "@/config/env";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/shared/errors/AppError";
import { serializeSubscription } from "@/shared/serializers/user.serializer";
import { logger } from "@/config/logger";
import { recordInvoiceById } from "@/modules/payments/payments.sync";
import {
  BILLING_AUDIT_ACTIONS,
  recordBillingAudit,
} from "@/modules/payments/billingAudit";
import { getPlanAvailability, getUsageConfig } from "@/modules/entitlements/entitlementSettings";
import { describeEntitlements } from "@/modules/entitlements/entitlementService";
import { describeUsage } from "@/modules/entitlements/usageService";
import { FEATURE_CATALOG } from "@/modules/entitlements/featureCatalog";
import { USAGE_METRIC_CATALOG } from "@/modules/entitlements/usageCatalog";
import { usageLimitFor } from "@/modules/entitlements/usagePolicy";
import {
  checkoutTaxOptions,
  getPlanPriceId,
  getStripe,
  isPaymentConfigured,
  planPriceId,
} from "./stripeClient";
import {
  DEFAULT_TRIAL_DAYS,
  deriveSubscriptionState,
  type DerivedSubscriptionState,
} from "./subscriptionLifecycle";
import {
  classifyPlanChange,
  describePlanChangeBilling,
  invoiceIdOf,
  prorationBehaviorFor,
} from "./planChangeBilling";
import {
  findPlan,
  LEGACY_PLAN_CODES,
  MEMBERSHIP_FEATURES,
  PLAN_CATALOGUE,
  planForSubscription,
  SUBSCRIPTION_PLANS,
  TIER_RANK,
  VAT_RATE_PERCENT,
  vatInclusivePrice,
  type PlanDefinition,
  type PlanTier,
} from "./planCatalogue";
import {
  applyCheckoutSession,
  applyStripeSubscription,
  idOf,
  isCancellationScheduled,
  isLiveStripeStatus,
  isMissingResource,
  planForStripeSubscription,
  releaseCheckoutReservation,
} from "./stripeSync";
import { handleStripeWebhook } from "./stripeWebhook";

type SubscribeResult = {
  subscription: ReturnType<typeof serializeSubscription>;
  payment: {
    required: boolean;
    mode: "checkout";
    checkoutUrl: string;
    sessionId: string;
  };
};

export type PlanSelection = { plan?: SubscriptionPlan; planCode?: string };

/**
 * How long a single in-flight Checkout reservation is held before it lapses.
 * The Stripe session is created with `expires_at` equal to the reservation
 * expiry, so both end together. Stripe requires `expires_at` to be at least
 * 30 minutes after it creates the session; the extra 2 minutes absorb request
 * latency and clock drift so that minimum is always met.
 */
const CHECKOUT_RESERVATION_MS = 32 * 60 * 1000;

/** Repeated identical plan-change requests inside this window reuse one Stripe update. */
const PLAN_CHANGE_IDEMPOTENCY_MS = 10 * 60 * 1000;

/** Stripe statuses that block starting another subscription for the same customer. */
const BLOCKING_STRIPE_STATUSES = new Set([
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "paused",
  "incomplete",
]);

const clientUrl = () => env.stripe.clientUrl.replace(/\/$/, "");

const formatDate = (date: Date | null) =>
  date ? date.toISOString().slice(0, 10) : "the end of the current period";

const conflicts = {
  alreadyActive: () =>
    new ConflictError("You are already subscribed to this plan", {
      code: "SUBSCRIPTION_ALREADY_ACTIVE",
    }),
  resumeAvailable: (accessEndsAt: Date | null) =>
    new ConflictError(
      `Your subscription stays active until ${formatDate(accessEndsAt)}. Resume it or change plan instead of starting a new subscription.`,
      { code: "SUBSCRIPTION_RESUME_AVAILABLE", accessEndsAt },
    ),
  planChangeRequired: () =>
    new ConflictError(
      "You already have an active subscription. Change your plan instead of starting a second subscription.",
      { code: "PLAN_CHANGE_REQUIRED" },
    ),
  paymentMethodUpdate: () =>
    new ConflictError(
      "Your last subscription payment did not go through. Update your payment method to restore access.",
      { code: "PAYMENT_METHOD_UPDATE_REQUIRED" },
    ),
  checkoutInProgress: () =>
    new ConflictError("A checkout is already in progress", {
      code: "CHECKOUT_IN_PROGRESS",
    }),
};

async function loadSubscription(userId: string) {
  const subscription = await prisma.subscription.findUnique({
    where: { userId },
  });
  if (!subscription) throw new NotFoundError("Subscription not found");
  return subscription;
}

async function loadUser(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { profile: true, subscription: true },
  });
  if (!user) throw new NotFoundError("User not found");
  return user;
}

/** Persist derived status / trial counters when they drift from stored values. */
async function syncLocalLifecycle(userId: string) {
  const current = await loadSubscription(userId);
  const derived = deriveSubscriptionState(current);

  const needsUpdate =
    current.status !== derived.status ||
    current.trialDaysLeft !== derived.trialDaysLeft;

  if (!needsUpdate) return current;

  return prisma.subscription.update({
    where: { userId },
    data: {
      status: derived.status,
      trialDaysLeft: derived.trialDaysLeft,
    },
  });
}

/** The member's Stripe customer id, created (and stored) on first use. */
export async function ensureStripeCustomer(userId: string): Promise<string> {
  const user = await loadUser(userId);
  const existing = user.subscription?.stripeCustomerId;
  const stripe = getStripe();

  // Reuse the stored customer only if it still exists in the configured Stripe
  // account. Ids created under a different key/account (test vs live, or a
  // rotated key) are stale and must be recreated, otherwise Checkout fails
  // with "No such customer".
  if (existing) {
    try {
      const customer = await stripe.customers.retrieve(existing);
      if (!(customer as { deleted?: boolean }).deleted) return existing;
    } catch (err) {
      logger.warn(
        { userId, customerId: existing, err },
        "Stored Stripe customer not found in this account — recreating",
      );
    }
  }

  const name = user.profile
    ? `${user.profile.firstName} ${user.profile.lastName}`.trim()
    : undefined;

  const customer = await stripe.customers.create({
    email: user.email,
    name: name || undefined,
    metadata: { userId },
  });

  await prisma.subscription.update({
    where: { userId },
    data: { stripeCustomerId: customer.id },
  });

  return customer.id;
}

const familyForRole = (role: Role) =>
  role === Role.SUPPLIER
    ? SubscriptionProductFamily.SUPPLIER
    : role === Role.USER
      ? SubscriptionProductFamily.MEMBER
      : null;

/**
 * The plan an account asked for, validated against its role, the Stripe
 * configuration and admin availability. Prices always come from the catalogue
 * and Stripe, never from the request.
 */
async function resolvePurchasablePlan(role: Role, selection: PlanSelection) {
  const code =
    selection.planCode ??
    (selection.plan === SubscriptionPlan.MONTHLY || selection.plan === SubscriptionPlan.YEARLY
      ? LEGACY_PLAN_CODES[selection.plan]
      : undefined);
  const plan = findPlan(code);
  if (!plan) throw new NotFoundError("Plan not found");

  const family = familyForRole(role);
  if (!family) {
    throw new ForbiddenError("Admin accounts do not hold subscriptions", {
      code: "SUBSCRIPTION_NOT_APPLICABLE",
    });
  }
  if (plan.family !== family) {
    throw new BadRequestError(
      family === SubscriptionProductFamily.SUPPLIER
        ? "Supplier accounts can only subscribe to supplier plans"
        : "Member accounts can only subscribe to member plans",
      { code: "PLAN_FAMILY_MISMATCH" },
    );
  }
  const availability = await getPlanAvailability();
  if (!planPriceId(plan) || !availability[plan.code]) {
    throw new BadRequestError("This plan is not currently available", {
      code: "PLAN_UNAVAILABLE",
    });
  }
  return plan;
}

/** Refuse a new Checkout while the account's linked Stripe subscription still bills. */
function assertNoLocalLiveSubscription(
  current: Subscription,
  derived: DerivedSubscriptionState,
  plan: PlanDefinition,
) {
  if (!current.stripeSubscriptionId) return;
  if (derived.status === SubscriptionStatus.PAST_DUE) throw conflicts.paymentMethodUpdate();
  if (derived.cancelAtPeriodEnd) throw conflicts.resumeAvailable(derived.accessEndsAt);
  if (derived.status === SubscriptionStatus.ACTIVE) {
    throw planForSubscription(current)?.code === plan.code
      ? conflicts.alreadyActive()
      : conflicts.planChangeRequired();
  }
}

/**
 * Stripe-side guard: the customer must have no subscription that still
 * bills (or is mid-payment), even one a missed webhook never linked locally.
 */
async function assertNoRemoteLiveSubscription(
  stripe: Stripe,
  customerId: string,
  userId: string,
  plan: PlanDefinition,
) {
  const { data } = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 20,
  });
  const blocking = data.filter((sub) => BLOCKING_STRIPE_STATUSES.has(sub.status));
  if (blocking.length === 0) return;

  for (const sub of blocking) {
    if (sub.status !== "incomplete") await applyStripeSubscription(sub, { userId });
  }
  const sub = blocking[0];
  if (sub.status === "incomplete") throw conflicts.checkoutInProgress();
  if (sub.status === "past_due" || sub.status === "unpaid" || sub.status === "paused") {
    throw conflicts.paymentMethodUpdate();
  }
  if (isCancellationScheduled(sub)) {
    throw conflicts.resumeAvailable(
      sub.cancel_at ? new Date(sub.cancel_at * 1000) : null,
    );
  }
  throw planForStripeSubscription(sub)?.code === plan.code
    ? conflicts.alreadyActive()
    : conflicts.planChangeRequired();
}

/** Plan a Checkout session was opened for (current or legacy metadata). */
const checkoutPlanCode = (session: Stripe.Checkout.Session) =>
  session.metadata?.planCode ??
  (session.metadata?.plan === SubscriptionPlan.YEARLY ||
  session.metadata?.plan === SubscriptionPlan.MONTHLY
    ? LEGACY_PLAN_CODES[session.metadata.plan]
    : undefined);

/**
 * Stripe's current view of a stored Checkout session, or null when this
 * Stripe account does not know it (stale or rotated key). Any other error
 * propagates: a session that cannot be checked may still be payable.
 */
async function retrieveCheckoutSession(stripe: Stripe, sessionId: string) {
  try {
    return (await stripe.checkout.sessions.retrieve(sessionId)) ?? null;
  } catch (err) {
    if (isMissingResource(err)) return null;
    throw err;
  }
}

/**
 * Make sure a superseded Checkout session can no longer be paid. A local
 * reservation lapsing proves nothing about Stripe, so the session is read
 * and expired there. Returns false when it may still be open.
 */
async function closeCheckoutSession(
  stripe: Stripe,
  sessionId: string,
  userId: string,
  known?: Stripe.Checkout.Session | null,
) {
  try {
    const session = known === undefined ? await retrieveCheckoutSession(stripe, sessionId) : known;
    if (!session || session.status !== "open") return true;
    await stripe.checkout.sessions.expire(sessionId);
    return true;
  } catch (err) {
    // expire() also fails when the session completed in the meantime.
    try {
      const session = await retrieveCheckoutSession(stripe, sessionId);
      if (!session || session.status !== "open") return true;
    } catch {
      // Still unverifiable; treated as open below.
    }
    logger.error({ userId, sessionId, err }, "Could not close a superseded Checkout session");
    return false;
  }
}

/**
 * An open Checkout may only be handed back while the customer has no other
 * subscription that bills: one can go live outside it (another session, the
 * Stripe dashboard) while it is still payable. When one has, the session is
 * closed so it cannot be paid twice. A subscription that is still mid-payment
 * (`incomplete`) is this checkout's own and does not block reuse.
 */
async function assertCheckoutReusable(
  stripe: Stripe,
  current: Subscription,
  plan: PlanDefinition,
  session: Stripe.Checkout.Session,
) {
  if (!current.stripeCustomerId) return;
  try {
    await assertNoRemoteLiveSubscription(stripe, current.stripeCustomerId, current.userId, plan);
  } catch (err) {
    if (!(err instanceof ConflictError)) {
      logger.warn({ userId: current.userId, err }, "Could not check Stripe before reusing a Checkout");
      throw conflicts.checkoutInProgress();
    }
    if ((err.details as { code?: string } | undefined)?.code === "CHECKOUT_IN_PROGRESS") return;
    await closeCheckoutSession(stripe, session.id, current.userId, session);
    throw err;
  }
}

/** Body for clearing a scheduled cancellation on a Stripe subscription. */
const clearScheduledCancellation = (
  stripeSub: Stripe.Subscription,
): Stripe.SubscriptionUpdateParams =>
  stripeSub.cancel_at_period_end ? { cancel_at_period_end: false } : { cancel_at: "" };

const requireStripeKey = () => {
  if (!env.stripe.secretKey) {
    throw new BadRequestError("Stripe payment is not configured");
  }
};

/** Linked Stripe subscription after checking it belongs to this account's customer. */
async function retrieveOwnedSubscription(stripe: Stripe, current: Subscription) {
  const stripeSub = await stripe.subscriptions.retrieve(current.stripeSubscriptionId!);
  const customerId = idOf(stripeSub.customer);
  if (current.stripeCustomerId && customerId !== current.stripeCustomerId) {
    throw new ConflictError("Subscription records are out of sync; contact support", {
      code: "SUBSCRIPTION_OUT_OF_SYNC",
    });
  }
  return stripeSub;
}

/** Undo a scheduled cancellation while the paid period is still running. */
async function resumeSubscription(userId: string) {
  requireStripeKey();
  await syncLocalLifecycle(userId);
  const current = await loadSubscription(userId);
  const derived = deriveSubscriptionState(current);
  if (
    !current.stripeSubscriptionId ||
    !derived.cancelAtPeriodEnd ||
    derived.status === SubscriptionStatus.PAST_DUE
  ) {
    throw new ConflictError("There is no scheduled cancellation to undo", {
      code: "NOTHING_TO_RESUME",
    });
  }

  const stripe = getStripe();
  const stripeSub = await retrieveOwnedSubscription(stripe, current);
  if (stripeSub.status !== "active" && stripeSub.status !== "trialing") {
    await applyStripeSubscription(stripeSub, { userId });
    throw new ConflictError(
      "This subscription has already ended. Start a new subscription instead.",
      { code: "SUBSCRIPTION_ENDED" },
    );
  }

  const updated = isCancellationScheduled(stripeSub)
    ? await stripe.subscriptions.update(stripeSub.id, clearScheduledCancellation(stripeSub))
    : stripeSub;
  const local = await applyStripeSubscription(updated, { userId });
  await recordBillingAudit({
    action: BILLING_AUDIT_ACTIONS.SUBSCRIPTION_RESUMED,
    actorId: userId,
    userId,
    details: { stripeSubscriptionId: stripeSub.id },
  });
  return serializeSubscription(local ?? (await loadSubscription(userId)));
}

const publicPlan = (plan: PlanDefinition, available: boolean) => {
  const inclusive = vatInclusivePrice(plan);
  return {
    code: plan.code,
    id: plan.id,
    family: plan.family,
    tier: plan.tier,
    label: plan.label,
    interval: plan.interval,
    price: plan.price / 100,
    currency: plan.currency.toUpperCase(),
    period: plan.period,
    vat: plan.vat,
    vatRatePercent: VAT_RATE_PERCENT,
    priceInclVat: inclusive === null ? null : inclusive / 100,
    available,
  };
};

/**
 * Lowest tier that includes each gated feature, so plan pages are generated
 * from the same catalogue the API enforces.
 */
const featureMatrix = () =>
  FEATURE_CATALOG.map(({ key, label, minimumTier }) => ({ key, label, minimumTier }));

/** Monthly allowances per tier, published only while an admin enforces them. */
async function publishedUsageLimits() {
  const config = await getUsageConfig();
  if (!config.enforced) return { enforced: false, period: "month" as const, metrics: [] };
  return {
    enforced: true,
    period: "month" as const,
    metrics: USAGE_METRIC_CATALOG.map((metric) => ({
      key: metric.key,
      label: metric.label,
      feature: metric.feature,
      limits: Object.fromEntries(
        (Object.keys(TIER_RANK) as PlanTier[]).map((tier) => [tier, usageLimitFor(config, tier, metric.key)]),
      ),
    })),
  };
}

export const subscriptionsService = {
  async getPlans() {
    const availability = await getPlanAvailability();
    const isAvailable = (plan: PlanDefinition) =>
      Boolean(planPriceId(plan)) && availability[plan.code];

    return {
      plans: PLAN_CATALOGUE.map((p) => {
        const definition = SUBSCRIPTION_PLANS.find((plan) => plan.id === p.id)!;
        return {
          id: p.id,
          label: p.label,
          price: p.price / 100,
          period: p.period,
          fullPrice: `€${(p.price / 100).toFixed(2)} / ${p.period}`,
          subscribeLabel: `Subscribe — €${(p.price / 100).toFixed(2)} / ${p.period}`,
          code: definition.code,
          available: availability[definition.code],
        };
      }),
      catalogue: SUBSCRIPTION_PLANS.filter((plan) => availability[plan.code]).map((plan) =>
        publicPlan(plan, isAvailable(plan)),
      ),
      features: MEMBERSHIP_FEATURES,
      featureMatrix: featureMatrix(),
      usageLimits: await publishedUsageLimits(),
      // Whether Checkout adds VAT through Stripe Tax; VAT-inclusive prices are only meaningful when it does.
      tax: { automatic: env.stripe.automaticTax, ratePercent: VAT_RATE_PERCENT },
      trialDays: DEFAULT_TRIAL_DAYS,
      paymentConfigured: isPaymentConfigured(),
      publishableKey: env.stripe.publishableKey || null,
    };
  },

  async getMine(userId: string) {
    const subscription = await syncLocalLifecycle(userId);
    return serializeSubscription(subscription);
  },

  /** Feature access plus the member's monthly allowances (`usage.enforced` is false until limits are switched on). */
  async getEntitlements(user: { id: string; role: Role }) {
    const [entitlements, usage] = await Promise.all([describeEntitlements(user), describeUsage(user)]);
    return { ...entitlements, usage };
  },

  /**
   * Start Stripe Checkout for a new subscription. Never grants access until
   * Stripe confirms payment. Refuses (409) when the account already has a
   * subscription that bills; plan changes and resumes have their own actions.
   * Concurrency-safe: one in-flight Checkout per account, reused on repeat clicks.
   */
  async subscribe(userId: string, selection: PlanSelection): Promise<SubscribeResult> {
    requireStripeKey();
    const user = await loadUser(userId);
    const plan = await resolvePurchasablePlan(user.role, selection);

    await syncLocalLifecycle(userId);
    const current = await loadSubscription(userId);
    assertNoLocalLiveSubscription(current, deriveSubscriptionState(current), plan);

    const stripe = getStripe();
    const now = new Date();
    const storedSessionId = current.stripeCheckoutSessionId;
    const heldUntil = current.checkoutSessionExpiresAt;
    const reservationLive = Boolean(heldUntil && heldUntil.getTime() > now.getTime());

    // A live reservation with no session stored yet: another request is creating it.
    if (reservationLive && !storedSessionId) throw conflicts.checkoutInProgress();

    // Within a live reservation, hand back its open Checkout when it sells the
    // same plan; otherwise that reservation is taken over and its session closed.
    let knownSession: Stripe.Checkout.Session | null | undefined;
    if (reservationLive && storedSessionId) {
      try {
        knownSession = await retrieveCheckoutSession(stripe, storedSessionId);
      } catch (err) {
        logger.warn({ userId, sessionId: storedSessionId, err }, "Could not read the open Checkout session");
        throw conflicts.checkoutInProgress();
      }
      if (
        knownSession?.status === "open" &&
        knownSession.url &&
        checkoutPlanCode(knownSession) === plan.code
      ) {
        await assertCheckoutReusable(stripe, current, plan, knownSession);
        return {
          subscription: serializeSubscription(current),
          payment: {
            required: true,
            mode: "checkout",
            checkoutUrl: knownSession.url,
            sessionId: knownSession.id,
          },
        };
      }
    }

    // Atomically claim the checkout window: compare-and-set on the state read
    // above, so exactly one concurrent request wins. The stored session id is
    // cleared while the new session is created; "live reservation, no session"
    // tells other requests that a creation is in flight.
    const reservationExpiry = new Date(now.getTime() + CHECKOUT_RESERVATION_MS);
    const reserved = await prisma.subscription.updateMany({
      where: {
        userId,
        stripeCheckoutSessionId: storedSessionId,
        OR: reservationLive
          ? [{ checkoutSessionExpiresAt: heldUntil }]
          : [{ checkoutSessionExpiresAt: null }, { checkoutSessionExpiresAt: { lte: now } }],
      },
      data: { checkoutSessionExpiresAt: reservationExpiry, stripeCheckoutSessionId: null },
    });
    if (reserved.count === 0) throw conflicts.checkoutInProgress();

    // Give the window back; the previous session id is restored so a session
    // that could not be closed is retried on the next attempt.
    const release = () =>
      prisma.subscription.updateMany({
        where: { userId, checkoutSessionExpiresAt: reservationExpiry, stripeCheckoutSessionId: null },
        data: { checkoutSessionExpiresAt: null, stripeCheckoutSessionId: storedSessionId },
      });

    let session: Stripe.Checkout.Session;
    let customerId: string;
    try {
      // Never open a second payable Checkout next to one that may still be paid.
      if (
        storedSessionId &&
        !(await closeCheckoutSession(stripe, storedSessionId, userId, knownSession))
      ) {
        throw conflicts.checkoutInProgress();
      }

      customerId = await ensureStripeCustomer(userId);
      await assertNoRemoteLiveSubscription(stripe, customerId, userId, plan);

      const metadata = {
        userId,
        plan: plan.interval,
        planCode: plan.code,
        productFamily: plan.family,
        kind: "subscription",
      };
      session = await stripe.checkout.sessions.create(
        {
          mode: "subscription",
          customer: customerId,
          line_items: [{ price: getPlanPriceId(plan), quantity: 1 }],
          success_url: `${clientUrl()}/subscription?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${clientUrl()}/subscription?checkout=cancelled`,
          client_reference_id: userId,
          metadata,
          subscription_data: { metadata },
          allow_promotion_codes: true,
          expires_at: Math.ceil(reservationExpiry.getTime() / 1000),
          ...checkoutTaxOptions(true),
        },
        // Scope idempotency to this reservation and plan so transparent
        // retries of the create call never yield a second Checkout session.
        {
          idempotencyKey: `checkout_${userId}_${plan.code}_${reservationExpiry.getTime()}`,
        },
      );
    } catch (err) {
      await release();
      throw err;
    }

    if (!session.url) {
      await release();
      throw new BadRequestError("Stripe did not return a Checkout URL");
    }

    // Intentionally not ACTIVE: only Stripe's confirmation changes access.
    const stored = await prisma.subscription.updateMany({
      where: { userId, checkoutSessionExpiresAt: reservationExpiry, stripeCheckoutSessionId: null },
      data: { stripeCheckoutSessionId: session.id, stripeCustomerId: customerId },
    });
    if (stored.count === 0) {
      // The reservation was lost meanwhile; a session the account no longer
      // tracks must not stay payable.
      await closeCheckoutSession(stripe, session.id, userId, session);
      throw conflicts.checkoutInProgress();
    }
    const refreshed = await loadSubscription(userId);

    return {
      subscription: serializeSubscription(refreshed),
      payment: {
        required: true,
        mode: "checkout",
        checkoutUrl: session.url,
        sessionId: session.id,
      },
    };
  },

  /**
   * Switch the live Stripe subscription to another plan in place — never a
   * second subscription. Upgrades and monthly ↔ yearly switches are invoiced
   * immediately (an interval switch also resets the billing date); same-interval
   * downgrades credit the unused time to the next invoice. With
   * `pending_if_incomplete`, a failed payment leaves the current plan untouched.
   * See `planChangeBilling.ts`.
   */
  async changePlan(userId: string, planCode: string) {
    requireStripeKey();
    const user = await loadUser(userId);
    const plan = await resolvePurchasablePlan(user.role, { planCode });

    await syncLocalLifecycle(userId);
    const current = await loadSubscription(userId);
    const derived = deriveSubscriptionState(current);
    if (derived.status === SubscriptionStatus.PAST_DUE) throw conflicts.paymentMethodUpdate();
    if (
      !current.stripeSubscriptionId ||
      (derived.status !== SubscriptionStatus.ACTIVE && !derived.cancelAtPeriodEnd)
    ) {
      throw new ConflictError(
        "You have no active paid subscription to change. Start a subscription instead.",
        { code: "NO_ACTIVE_SUBSCRIPTION" },
      );
    }

    const stripe = getStripe();
    const stripeSub = await retrieveOwnedSubscription(stripe, current);
    if (stripeSub.status !== "active" && stripeSub.status !== "trialing") {
      await applyStripeSubscription(stripeSub, { userId });
      throw new ConflictError("Your subscription is no longer active", {
        code: "SUBSCRIPTION_NOT_ACTIVE",
      });
    }

    const scheduled = isCancellationScheduled(stripeSub);
    const currentPlan = planForStripeSubscription(stripeSub);
    if (currentPlan?.code === plan.code) {
      if (!scheduled) throw conflicts.alreadyActive();
      return {
        subscription: await resumeSubscription(userId),
        change: { status: "resumed" as const },
      };
    }

    const item = stripeSub.items.data[0];
    const targetPrice = getPlanPriceId(plan);
    const kind = classifyPlanChange(currentPlan, plan);
    const previousInvoiceId = invoiceIdOf(stripeSub.latest_invoice);
    const window = Math.floor(Date.now() / PLAN_CHANGE_IDEMPOTENCY_MS);

    let updated = await stripe.subscriptions.update(
      stripeSub.id,
      {
        items: [{ id: item.id, price: targetPrice }],
        proration_behavior: prorationBehaviorFor(kind),
        payment_behavior: "pending_if_incomplete",
        expand: ["latest_invoice"],
      },
      { idempotencyKey: `plan_change_${stripeSub.id}_${item.price.id}_${targetPrice}_${window}` },
    );
    const pending = Boolean(updated.pending_update);
    if (!pending && scheduled) {
      updated = await stripe.subscriptions.update(stripeSub.id, {
        ...clearScheduledCancellation(stripeSub),
        expand: ["latest_invoice"],
      });
    }

    const local = await applyStripeSubscription(updated, { userId });
    await recordBillingAudit({
      action: BILLING_AUDIT_ACTIONS.PLAN_CHANGE_REQUESTED,
      actorId: userId,
      userId,
      details: { from: currentPlan?.code ?? null, to: plan.code, kind, pending },
    });

    const invoice = updated.latest_invoice;
    const subscription = serializeSubscription(local ?? (await loadSubscription(userId)));
    if (pending) {
      return {
        subscription,
        change: {
          status: "payment_required" as const,
          kind,
          invoiceUrl:
            invoice && typeof invoice === "object" ? invoice.hosted_invoice_url ?? null : null,
        },
      };
    }
    // Reported from what Stripe actually did, not from what was requested.
    const billed = describePlanChangeBilling(kind, previousInvoiceId, updated);
    return {
      subscription,
      change: {
        status: "applied" as const,
        kind,
        proration: billed.proration,
        invoice: billed.invoice,
      },
    };
  },

  resume: resumeSubscription,

  /** Stripe Customer Portal for payment-method updates and invoices. */
  async createBillingPortalSession(userId: string) {
    requireStripeKey();
    const current = await loadSubscription(userId);
    if (!current.stripeCustomerId) {
      throw new ConflictError("There is no billing account for this user yet", {
        code: "NO_BILLING_ACCOUNT",
      });
    }
    const session = await getStripe().billingPortal.sessions.create({
      customer: current.stripeCustomerId,
      return_url: `${clientUrl()}/subscription`,
    });
    return { url: session.url };
  },

  /**
   * After returning from Checkout, confirm the session and sync if the
   * webhook lagged. Only the account that started the session may confirm it.
   */
  async confirmCheckout(userId: string, sessionId: string) {
    requireStripeKey();
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["subscription"],
    });

    const metaOwner = session.metadata?.userId;
    const refOwner = session.client_reference_id;
    const owned =
      (metaOwner || refOwner) &&
      (!metaOwner || metaOwner === userId) &&
      (!refOwner || refOwner === userId);
    if (!owned) {
      throw new ForbiddenError("Checkout session does not belong to this user", {
        code: "CHECKOUT_SESSION_NOT_OWNED",
      });
    }
    if (session.mode !== "subscription") {
      throw new BadRequestError("Not a subscription checkout session");
    }

    const current = await loadSubscription(userId);
    const sessionCustomer = idOf(session.customer);
    if (current.stripeCustomerId && sessionCustomer && sessionCustomer !== current.stripeCustomerId) {
      throw new ForbiddenError("Checkout session does not belong to this user", {
        code: "CHECKOUT_SESSION_NOT_OWNED",
      });
    }

    if (session.status === "expired") {
      await releaseCheckoutReservation(session.id);
    } else {
      await applyCheckoutSession(session, userId);
    }

    // Show the first invoice in the member's history even if the webhook lags.
    if (session.invoice) {
      await recordInvoiceById(session.invoice, { userId }).catch((err) =>
        logger.warn({ userId, sessionId, err }, "Could not record checkout invoice"),
      );
    }

    return serializeSubscription(await syncLocalLifecycle(userId));
  },

  /**
   * Cancel at the end of the paid period (access continues until then). A
   * trial with no paid subscription ends immediately.
   */
  async cancel(userId: string) {
    await syncLocalLifecycle(userId);
    const current = await loadSubscription(userId);
    const derived = deriveSubscriptionState(current);

    if (
      derived.status !== SubscriptionStatus.ACTIVE &&
      derived.status !== SubscriptionStatus.TRIAL &&
      derived.status !== SubscriptionStatus.PAST_DUE &&
      !(derived.status === SubscriptionStatus.CANCELLED && derived.cancelAtPeriodEnd)
    ) {
      throw new BadRequestError("There is no active subscription to cancel");
    }

    if (derived.cancelAtPeriodEnd) {
      return serializeSubscription(current);
    }

    // Local Free trial — including rows that still hold Stripe ids because app
    // access was detached from billing. Never call Stripe cancel for those.
    if (
      derived.status === SubscriptionStatus.TRIAL &&
      (!current.stripeSubscriptionId || current.appAccessDetachedFromStripe)
    ) {
      const subscription = await prisma.subscription.update({
        where: { userId },
        data: {
          status: SubscriptionStatus.CANCELLED,
          trialDaysLeft: 0,
          renewalDate: new Date(),
          nextPayment: null,
        },
      });
      return serializeSubscription(subscription);
    }

    if (current.stripeSubscriptionId) {
      // Never mark a Stripe-billed subscription cancelled locally without telling Stripe.
      requireStripeKey();
      const stripe = getStripe();
      const stripeSub = await stripe.subscriptions.update(current.stripeSubscriptionId, {
        cancel_at_period_end: true,
      });
      const updated = await applyStripeSubscription(stripeSub, { userId });
      return serializeSubscription(updated ?? (await loadSubscription(userId)));
    }

    const subscription = await prisma.subscription.update({
      where: { userId },
      data: { status: SubscriptionStatus.CANCELLED, nextPayment: null },
    });
    return serializeSubscription(subscription);
  },

  /**
   * Re-read the account's subscriptions from Stripe and bring the local row
   * in line. Extra live subscriptions are reported, never cancelled
   * automatically (cancelling or refunding is an admin decision).
   */
  async reconcile(userId: string, actorId?: string) {
    const before = await loadSubscription(userId);
    if (!before.stripeCustomerId || !env.stripe.secretKey) {
      const after = await syncLocalLifecycle(userId);
      return {
        changed: after.status !== before.status,
        note: before.stripeCustomerId
          ? "Stripe is not configured; only the local lifecycle was refreshed"
          : "No Stripe customer on file; only the local lifecycle was refreshed",
        subscription: serializeSubscription(after),
        stripeSubscriptions: [],
        duplicates: [] as string[],
      };
    }

    const stripe = getStripe();
    const { data } = await stripe.subscriptions.list({
      customer: before.stripeCustomerId,
      status: "all",
      limit: 20,
    });
    const all = [...data];
    if (before.stripeSubscriptionId && !all.some((sub) => sub.id === before.stripeSubscriptionId)) {
      try {
        all.push(await stripe.subscriptions.retrieve(before.stripeSubscriptionId));
      } catch (err) {
        logger.warn({ userId, err }, "Linked Stripe subscription could not be retrieved");
      }
    }

    const live = all
      .filter((sub) => isLiveStripeStatus(sub.status))
      .sort((a, b) => b.created - a.created);
    const canonical =
      live.find((sub) => sub.id === before.stripeSubscriptionId) ??
      live[0] ??
      all.find((sub) => sub.id === before.stripeSubscriptionId);

    if (canonical) await applyStripeSubscription(canonical, { userId });
    const duplicates = live.filter((sub) => sub.id !== canonical?.id).map((sub) => sub.id);
    if (duplicates.length > 0) {
      await recordBillingAudit({
        action: BILLING_AUDIT_ACTIONS.DUPLICATE_STRIPE_SUBSCRIPTION,
        actorId: actorId ?? null,
        userId,
        details: { current: canonical?.id ?? null, duplicates },
      });
    }

    const after = await syncLocalLifecycle(userId);
    const changed = (["status", "planCode", "stripeSubscriptionId", "stripeStatus"] as const).some(
      (field) => before[field] !== after[field],
    ) || before.renewalDate?.getTime() !== after.renewalDate?.getTime();

    await recordBillingAudit({
      action: BILLING_AUDIT_ACTIONS.SUBSCRIPTION_RECONCILED,
      actorId: actorId ?? null,
      userId,
      details: {
        changed,
        before: { status: before.status, planCode: before.planCode, stripeSubscriptionId: before.stripeSubscriptionId },
        after: { status: after.status, planCode: after.planCode, stripeSubscriptionId: after.stripeSubscriptionId },
        duplicates,
      },
    });

    return {
      changed,
      subscription: serializeSubscription(after),
      stripeSubscriptions: all.map((sub) => ({
        id: sub.id,
        status: sub.status,
        planCode: planForStripeSubscription(sub)?.code ?? null,
        cancelAtPeriodEnd: isCancellationScheduled(sub),
        createdAt: new Date(sub.created * 1000),
      })),
      duplicates,
    };
  },

  handleStripeWebhook,
};

export { applyStripeSubscription, applyCheckoutSession } from "./stripeSync";
export { PLAN_CATALOGUE, MEMBERSHIP_FEATURES, DEFAULT_TRIAL_DAYS };
