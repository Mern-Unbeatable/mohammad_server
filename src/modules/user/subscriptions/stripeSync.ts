import type Stripe from "stripe";
import {
  Subscription,
  SubscriptionPlan,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { logger } from "@/config/logger";
import {
  BILLING_AUDIT_ACTIONS,
  recordBillingAudit,
} from "@/modules/payments/billingAudit";
import {
  recordAdCheckoutSession,
  recordInvoiceById,
} from "@/modules/payments/payments.sync";
import { getStripe, planForStripePriceId } from "./stripeClient";
import { findPlan, LEGACY_PLAN_CODES, type PlanDefinition } from "./planCatalogue";

/**
 * Stripe → local synchronisation. Every write here is derived from a
 * Subscription object freshly read from Stripe, so applying the same state
 * twice, or in a different order, converges on Stripe's current state.
 */

/** Stripe statuses in which a subscription still exists and can bill the customer. */
const LIVE_STRIPE_STATUSES = new Set(["active", "trialing", "past_due", "unpaid", "paused"]);

export const isLiveStripeStatus = (status: string | null | undefined) =>
  Boolean(status && LIVE_STRIPE_STATUSES.has(status));

export const idOf = (ref: string | { id: string } | null | undefined) =>
  !ref ? null : typeof ref === "string" ? ref : ref.id;

const unixToDate = (seconds: number | null | undefined) =>
  seconds ? new Date(seconds * 1000) : null;

export const isMissingResource = (err: unknown) =>
  (err as { code?: string } | null)?.code === "resource_missing";

/** Plan sold by a Stripe subscription: its Price first, then our checkout metadata. */
export function planForStripeSubscription(
  stripeSub: Stripe.Subscription,
): PlanDefinition | undefined {
  const priceId = stripeSub.items.data[0]?.price?.id;
  const legacy = stripeSub.metadata?.plan;
  return (
    planForStripePriceId(priceId) ??
    findPlan(stripeSub.metadata?.planCode) ??
    (legacy === SubscriptionPlan.MONTHLY || legacy === SubscriptionPlan.YEARLY
      ? findPlan(LEGACY_PLAN_CODES[legacy])
      : undefined)
  );
}

export const isCancellationScheduled = (stripeSub: Stripe.Subscription) =>
  stripeSub.cancel_at_period_end || Boolean(stripeSub.cancel_at);

export type StripeLifecycleState = {
  status: SubscriptionStatus;
  /** Last moment paid access is valid (stored as `renewalDate`). */
  accessEndsAt: Date | null;
  nextPayment: Date | null;
  periodStart: Date | null;
};

/**
 * Local lifecycle state for a Stripe subscription. Returns null for
 * `incomplete` / `incomplete_expired`: the first payment never succeeded, so
 * nothing about the account may change (an existing trial stays intact).
 */
export function mapStripeLifecycle(stripeSub: Stripe.Subscription): StripeLifecycleState | null {
  const item = stripeSub.items.data[0];
  const periodStart = unixToDate(item?.current_period_start);
  const periodEnd = unixToDate(item?.current_period_end);

  switch (stripeSub.status) {
    case "active":
    case "trialing": {
      if (isCancellationScheduled(stripeSub)) {
        return {
          status: SubscriptionStatus.CANCELLED,
          accessEndsAt: unixToDate(stripeSub.cancel_at) ?? periodEnd,
          nextPayment: null,
          periodStart,
        };
      }
      return {
        status: SubscriptionStatus.ACTIVE,
        accessEndsAt: periodEnd,
        nextPayment: periodEnd,
        periodStart,
      };
    }
    case "past_due":
      // Renewal failed and Stripe is retrying: access is withheld until it is paid.
      return {
        status: SubscriptionStatus.PAST_DUE,
        accessEndsAt: periodEnd,
        nextPayment: null,
        periodStart,
      };
    case "canceled":
      // Ended — at period end, or immediately when cancelled from Stripe.
      return {
        status: SubscriptionStatus.EXPIRED,
        accessEndsAt:
          unixToDate(stripeSub.ended_at) ?? unixToDate(stripeSub.canceled_at) ?? new Date(),
        nextPayment: null,
        periodStart,
      };
    case "unpaid":
    case "paused":
      return {
        status: SubscriptionStatus.EXPIRED,
        accessEndsAt: periodEnd,
        nextPayment: null,
        periodStart,
      };
    default:
      return null;
  }
}

/**
 * Local row a Stripe subscription belongs to. Match order: the linked
 * subscription id, then the user named by trusted metadata/caller, then the
 * Stripe customer.
 */
async function findLocalSubscription(
  stripeSub: Stripe.Subscription,
  customerId: string | null,
  userId: string | undefined,
): Promise<{ row: Subscription; matchedBy: "subscription" | "user" | "customer" } | null> {
  const bySubscription = await prisma.subscription.findUnique({
    where: { stripeSubscriptionId: stripeSub.id },
  });
  if (bySubscription) return { row: bySubscription, matchedBy: "subscription" };

  const owner = userId ?? stripeSub.metadata?.userId;
  if (owner) {
    const byUser = await prisma.subscription.findUnique({ where: { userId: owner } });
    if (byUser) return { row: byUser, matchedBy: "user" };
  }

  if (customerId) {
    const byCustomer = await prisma.subscription.findFirst({
      where: { stripeCustomerId: customerId },
    });
    if (byCustomer) return { row: byCustomer, matchedBy: "customer" };
  }
  return null;
}

/** Whether the subscription a row is currently linked to is still billing in Stripe. */
async function linkedSubscriptionIsLive(row: Subscription) {
  if (!row.stripeSubscriptionId) return false;
  try {
    const current = await getStripe().subscriptions.retrieve(row.stripeSubscriptionId);
    return isLiveStripeStatus(current.status);
  } catch (err) {
    if (isMissingResource(err)) return false;
    throw err;
  }
}

/**
 * Apply a Stripe Subscription onto the account's local row.
 *
 * - Unpaid first attempts (`incomplete*`) never change status, plan or trial.
 * - Events about an older subscription never overwrite the current one.
 * - A second live subscription for the same account is recorded as a
 *   billing anomaly and left for an admin; the current link is kept.
 * - The link is written only if it is still the one read here, so two
 *   concurrent events for different subscriptions cannot both claim the row.
 */
export async function applyStripeSubscription(
  stripeSub: Stripe.Subscription,
  options: { userId?: string } = {},
  attempt = 0,
): Promise<Subscription | null> {
  const customerId = idOf(stripeSub.customer);
  const match = await findLocalSubscription(stripeSub, customerId, options.userId);
  if (!match) {
    logger.warn(
      { stripeSubscriptionId: stripeSub.id, customerId },
      "No local subscription matched Stripe subscription",
    );
    return null;
  }
  const local = match.row;

  if (
    match.matchedBy !== "subscription" &&
    local.stripeCustomerId &&
    customerId &&
    local.stripeCustomerId !== customerId
  ) {
    await recordBillingAudit({
      action: BILLING_AUDIT_ACTIONS.STRIPE_CUSTOMER_MISMATCH,
      userId: local.userId,
      details: {
        stripeSubscriptionId: stripeSub.id,
        subscriptionCustomer: customerId,
        accountCustomer: local.stripeCustomerId,
      },
    });
    logger.warn(
      { userId: local.userId, stripeSubscriptionId: stripeSub.id },
      "Stripe subscription customer does not match the account — not applied",
    );
    return local;
  }

  const state = mapStripeLifecycle(stripeSub);
  const isLinked = local.stripeSubscriptionId === stripeSub.id;

  if (!state) {
    if (!isLinked) return local;
    // Rows linked to an unpaid attempt by older code: unlink it and drop any paid status it was given.
    return prisma.subscription.update({
      where: { id: local.id },
      data: {
        stripeStatus: stripeSub.status,
        ...(stripeSub.status === "incomplete_expired"
          ? {
              stripeSubscriptionId: null,
              ...(local.status === SubscriptionStatus.TRIAL
                ? {}
                : { status: SubscriptionStatus.EXPIRED, nextPayment: null }),
            }
          : {}),
      },
    });
  }

  if (local.stripeSubscriptionId && !isLinked) {
    if (!isLiveStripeStatus(stripeSub.status)) {
      logger.info(
        { userId: local.userId, current: local.stripeSubscriptionId, event: stripeSub.id },
        "Ignoring state change of a subscription the account no longer uses",
      );
      return local;
    }
    if (await linkedSubscriptionIsLive(local)) {
      await recordBillingAudit({
        action: BILLING_AUDIT_ACTIONS.DUPLICATE_STRIPE_SUBSCRIPTION,
        userId: local.userId,
        details: {
          current: local.stripeSubscriptionId,
          duplicate: stripeSub.id,
          duplicateStatus: stripeSub.status,
        },
      });
      logger.error(
        { userId: local.userId, current: local.stripeSubscriptionId, duplicate: stripeSub.id },
        "Second live Stripe subscription for one account — left for admin reconciliation",
      );
      return local;
    }
  }

  const item = stripeSub.items.data[0];
  const plan = planForStripeSubscription(stripeSub);
  const metadataFamily = stripeSub.metadata?.productFamily;
  const family =
    plan?.family ??
    (metadataFamily === SubscriptionProductFamily.SUPPLIER ||
    metadataFamily === SubscriptionProductFamily.MEMBER
      ? metadataFamily
      : local.productFamily);

  // App access was intentionally detached from Stripe (e.g. migrated to Basic Free
  // while billing remains active). Keep Stripe ids/status mirrored for ops and
  // payment history, but never restore paid plan/status/trial fields.
  if (local.appAccessDetachedFromStripe) {
    const mirrored = await prisma.subscription.updateMany({
      where: { id: local.id, stripeSubscriptionId: local.stripeSubscriptionId },
      data: {
        stripeCustomerId: customerId ?? local.stripeCustomerId,
        stripeSubscriptionId: stripeSub.id,
        stripePriceId: item?.price?.id ?? local.stripePriceId,
        stripeStatus: stripeSub.status,
        cancelAtPeriodEnd: isCancellationScheduled(stripeSub),
        renewalDate: state.accessEndsAt ?? local.renewalDate,
        nextPayment: state.nextPayment,
      },
    });
    if (mirrored.count === 0) {
      if (attempt < 2) return applyStripeSubscription(stripeSub, options, attempt + 1);
      throw new Error(`Subscription link for ${stripeSub.id} kept changing; retry the event`);
    }
    logger.info(
      { userId: local.userId, stripeSubscriptionId: stripeSub.id },
      "Stripe billing mirrored; app access remains detached from Stripe",
    );
    return prisma.subscription.findUnique({ where: { id: local.id } });
  }

  const written = await prisma.subscription.updateMany({
    where: { id: local.id, stripeSubscriptionId: local.stripeSubscriptionId },
    data: {
      plan:
        plan?.interval ??
        (local.plan === SubscriptionPlan.FREE ? SubscriptionPlan.MONTHLY : local.plan),
      planCode: plan?.code ?? local.planCode,
      productFamily: family,
      status: state.status,
      amount: item?.price?.unit_amount ?? plan?.price ?? local.amount,
      billingCycle: plan?.billingCycle ?? local.billingCycle,
      startDate: state.periodStart ?? local.startDate,
      renewalDate: state.accessEndsAt ?? local.renewalDate,
      nextPayment: state.nextPayment,
      paymentMethod: "Stripe",
      // A paid subscription ends any trial.
      trialDaysLeft: 0,
      checkoutSessionExpiresAt: null,
      stripeCustomerId: customerId ?? local.stripeCustomerId,
      stripeSubscriptionId: stripeSub.id,
      stripePriceId: item?.price?.id ?? local.stripePriceId,
      stripeStatus: stripeSub.status,
      cancelAtPeriodEnd: isCancellationScheduled(stripeSub),
    },
  });
  if (written.count === 0) {
    // Another event re-linked the row meanwhile: re-evaluate against the new link.
    if (attempt < 2) return applyStripeSubscription(stripeSub, options, attempt + 1);
    throw new Error(`Subscription link for ${stripeSub.id} kept changing; retry the event`);
  }
  return prisma.subscription.findUnique({ where: { id: local.id } });
}

/** Re-read a subscription so a delayed event can never apply stale state. */
async function freshSubscription(stripeSub: Stripe.Subscription) {
  try {
    return await getStripe().subscriptions.retrieve(stripeSub.id);
  } catch (err) {
    if (isMissingResource(err)) return stripeSub;
    throw err;
  }
}

/**
 * Apply a subscription-mode Checkout Session. `trustedUserId` is only passed
 * by callers that verified ownership; webhooks rely on our own signed metadata.
 */
export async function applyCheckoutSession(
  session: Stripe.Checkout.Session,
  trustedUserId?: string,
) {
  if (session.mode !== "subscription" || !session.subscription) return null;
  const stripeSub =
    typeof session.subscription === "string"
      ? await getStripe().subscriptions.retrieve(session.subscription)
      : session.subscription;
  return applyStripeSubscription(stripeSub, {
    userId: trustedUserId ?? session.metadata?.userId ?? undefined,
  });
}

/** An abandoned Checkout frees the account's reservation immediately. */
export async function releaseCheckoutReservation(sessionId: string) {
  await prisma.subscription.updateMany({
    where: { stripeCheckoutSessionId: sessionId },
    data: { checkoutSessionExpiresAt: null },
  });
}

/** Apply one verified Stripe event to local state. Idempotent and order-independent. */
export async function processStripeEvent(event: Stripe.Event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      // One-time advertising-fee payments are tagged with metadata.kind = "ad".
      if (session.mode === "payment" && session.metadata?.kind === "ad") {
        if (event.type !== "checkout.session.completed") break;
        const { advertisementsService } =
          await import("@/modules/supplier/advertisements/advertisements.service");
        await advertisementsService.applyAdCheckoutSession(session);
        await recordAdCheckoutSession(session);
      } else {
        await applyCheckoutSession(session);
      }
      break;
    }
    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode === "subscription") await releaseCheckoutReservation(session.id);
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const stripeSub = await freshSubscription(event.data.object as Stripe.Subscription);
      await applyStripeSubscription(stripeSub);
      break;
    }
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.payment_action_required": {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = idOf(invoice.parent?.subscription_details?.subscription ?? null);
      if (subId) {
        await applyStripeSubscription(await getStripe().subscriptions.retrieve(subId));
      }
      // Payment history; re-reads the invoice so a late event can't regress it.
      await recordInvoiceById(invoice.id);
      break;
    }
    case "invoice.finalized":
    case "invoice.voided":
    case "invoice.marked_uncollectible": {
      await recordInvoiceById((event.data.object as Stripe.Invoice).id);
      break;
    }
    default:
      logger.debug({ type: event.type }, "Unhandled Stripe webhook event");
  }
}
