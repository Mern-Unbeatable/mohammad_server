import {
  PaymentKind,
  PaymentStatus,
  Prisma,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { ConflictError, NotFoundError } from "@/shared/errors/AppError";
import { serializeSubscription } from "@/shared/serializers/user.serializer";
import { serializePayment } from "@/modules/payments/payments.mapper";
import {
  BILLING_AUDIT_ACTIONS,
  writeBillingAudit,
} from "@/modules/payments/billingAudit";
import { FEATURE_CATALOG } from "@/modules/entitlements/featureCatalog";
import { describeEntitlements } from "@/modules/entitlements/entitlementService";
import { entitlementGrantsService, type GrantInput } from "@/modules/entitlements/entitlementGrants.service";
import {
  BILLING_SETTING_KEYS,
  getPlanAvailability,
  getPolicyConfig,
  getUsageConfig,
  invalidateBillingSettings,
  saveBillingSetting,
} from "@/modules/entitlements/entitlementSettings";
import { USAGE_METRIC_CATALOG, type UsageMetricKey } from "@/modules/entitlements/usageCatalog";
import {
  findPlan,
  SUBSCRIPTION_PLANS,
  TIER_RANK,
  type PlanTier,
} from "@/modules/user/subscriptions/planCatalogue";
import { planPriceId } from "@/modules/user/subscriptions/stripeClient";
import { subscriptionsService } from "@/modules/user/subscriptions/subscriptions.service";
import type { UpdatePolicyInput, UpdateUsageLimitsInput } from "./subscriptions.validators";

const DAY_MS = 86_400_000;
const ISSUE_LIMIT = 100;

/** Accounts whose linked Stripe subscription still bills. */
const BILLED_STATUSES = [
  SubscriptionStatus.ACTIVE,
  SubscriptionStatus.CANCELLED,
  SubscriptionStatus.PAST_DUE,
];

const userSummarySelect = {
  userId: true,
  planCode: true,
  status: true,
  stripeStatus: true,
  renewalDate: true,
  stripeSubscriptionId: true,
  updatedAt: true,
  user: { select: { email: true, role: true } },
} satisfies Prisma.SubscriptionSelect;

/** Read settings straight from the database so admins never see a cached value. */
const freshSettings = async () => {
  invalidateBillingSettings();
  const [availability, policy] = await Promise.all([getPlanAvailability(), getPolicyConfig()]);
  return { availability, policy };
};

const hasPurchasableSupplierPlan = (availability: Record<string, boolean>) =>
  SUBSCRIPTION_PLANS.some(
    (plan) =>
      plan.family === SubscriptionProductFamily.SUPPLIER &&
      availability[plan.code] &&
      Boolean(planPriceId(plan)),
  );

/** A member plan above Basic is on sale, so a member who reaches a Basic limit can upgrade. */
const hasPurchasableUpgradePlan = (availability: Record<string, boolean>) =>
  SUBSCRIPTION_PLANS.some(
    (plan) =>
      plan.family === SubscriptionProductFamily.MEMBER &&
      TIER_RANK[plan.tier] > TIER_RANK.BASIC &&
      availability[plan.code] &&
      Boolean(planPriceId(plan)),
  );

const upgradePlanUnavailable = (message: string) =>
  new ConflictError(message, { code: "UPGRADE_PLAN_UNAVAILABLE" });

export const adminSubscriptionsService = {
  /** Catalogue with configuration state and subscriber counts. Price IDs themselves are not returned. */
  async listPlans() {
    const { availability } = await freshSettings();
    const counts = await prisma.subscription.groupBy({
      by: ["planCode"],
      where: { stripeSubscriptionId: { not: null }, status: { in: BILLED_STATUSES } },
      _count: { _all: true },
    });

    return SUBSCRIPTION_PLANS.map((plan) => {
      const configured = Boolean(planPriceId(plan));
      return {
        code: plan.code,
        id: plan.id,
        family: plan.family,
        tier: plan.tier,
        label: plan.label,
        interval: plan.interval,
        price: plan.price / 100,
        currency: plan.currency.toUpperCase(),
        vat: plan.vat,
        priceEnvKey: plan.priceEnvKey,
        stripePriceConfigured: configured,
        enabled: availability[plan.code],
        purchasable: configured && availability[plan.code],
        billedSubscribers: counts.find((row) => row.planCode === plan.code)?._count._all ?? 0,
      };
    });
  },

  /**
   * Offer or withdraw a plan for new purchases. Existing subscribers keep
   * billing and access on a disabled plan until they cancel or switch.
   */
  async setPlanAvailability(code: string, enabled: boolean, actorId: string) {
    if (!findPlan(code)) throw new NotFoundError("Plan not found");
    const { availability } = await freshSettings();
    const next = { ...availability, [code]: enabled };
    if (
      !enabled &&
      (await getUsageConfig()).enforced &&
      hasPurchasableUpgradePlan(availability) &&
      !hasPurchasableUpgradePlan(next)
    ) {
      throw upgradePlanUnavailable(
        "Usage limits are on: switch them off before withdrawing the last plan above Basic",
      );
    }

    await prisma.$transaction(async (tx) => {
      await saveBillingSetting(tx, BILLING_SETTING_KEYS.planAvailability, next);
      await writeBillingAudit(tx, {
        action: BILLING_AUDIT_ACTIONS.PLAN_AVAILABILITY_CHANGED,
        actorId,
        details: { code, before: availability[code], after: enabled },
      });
    });
    invalidateBillingSettings();
    return (await this.listPlans()).find((plan) => plan.code === code)!;
  },

  async getPolicy() {
    const { availability, policy } = await freshSettings();
    return {
      ...policy,
      supplierPlansAvailable: hasPurchasableSupplierPlan(availability),
      features: FEATURE_CATALOG,
    };
  },

  /**
   * Update the entitlement policy. Supplier enforcement can only be switched
   * on once a supplier plan can actually be bought, and by default every
   * current supplier is grandfathered in the same transaction.
   */
  async updatePolicy(input: UpdatePolicyInput, actorId: string) {
    const { availability, policy } = await freshSettings();
    const next = {
      professionalFreeFeatures: input.professionalFreeFeatures
        ? [...new Set(input.professionalFreeFeatures)]
        : policy.professionalFreeFeatures,
      supplierPlanEnforcement: input.supplierPlanEnforcement ?? policy.supplierPlanEnforcement,
    };
    const enabling = next.supplierPlanEnforcement && !policy.supplierPlanEnforcement;
    if (enabling && !hasPurchasableSupplierPlan(availability)) {
      throw new ConflictError(
        "Supplier plan enforcement needs at least one purchasable supplier plan",
        { code: "SUPPLIER_PLANS_UNAVAILABLE" },
      );
    }

    const grandfathered = await prisma.$transaction(async (tx) => {
      await saveBillingSetting(tx, BILLING_SETTING_KEYS.entitlementPolicy, next);
      const result =
        enabling && input.grandfatherExistingSuppliers !== false
          ? await entitlementGrantsService.grandfatherSuppliers(
              {
                reason: input.grandfatherReason ?? "Existing supplier at supplier-plan launch",
                expiresAt: input.grandfatherUntil ?? null,
              },
              actorId,
              tx,
            )
          : { granted: 0 };
      await writeBillingAudit(tx, {
        action: BILLING_AUDIT_ACTIONS.POLICY_CHANGED,
        actorId,
        details: { before: policy, after: next, grandfathered: result.granted },
      });
      return result.granted;
    });
    invalidateBillingSettings();
    return { ...(await this.getPolicy()), grandfathered };
  },

  async getUsageLimits() {
    const { availability } = await freshSettings();
    const config = await getUsageConfig();
    return {
      ...config,
      upgradePlanAvailable: hasPurchasableUpgradePlan(availability),
      period: "month" as const,
      tiers: ["BASIC", "STANDARD", "PREMIUM"] as const,
      metrics: USAGE_METRIC_CATALOG,
    };
  },

  /**
   * Update the monthly usage caps. Nothing is enforced until `enforced` is
   * true, so limits can be prepared and reviewed first. Merges per tier and
   * metric; `null` removes a cap.
   *
   * Enforcement can only be switched on while a plan above Basic is on sale.
   * The first time it is, every billed Basic subscriber is grandfathered to
   * Standard limits in the same transaction.
   */
  async updateUsageLimits(input: UpdateUsageLimitsInput, actorId: string) {
    const { availability } = await freshSettings();
    const before = await getUsageConfig();
    const limits = structuredClone(before.limits);
    for (const [tier, metrics] of Object.entries(input.limits ?? {})) {
      const caps = (limits[tier as PlanTier] ??= {});
      for (const [metric, value] of Object.entries(metrics ?? {})) {
        if (value === null) delete caps[metric as UsageMetricKey];
        else caps[metric as UsageMetricKey] = value;
      }
      if (!Object.keys(caps).length) delete limits[tier as PlanTier];
    }
    const enforced = input.enforced ?? before.enforced;
    const enabling = enforced && !before.enforced;
    if (enabling && !hasPurchasableUpgradePlan(availability)) {
      throw upgradePlanUnavailable(
        "Usage limits need a plan above Basic on sale, so members who reach a limit can upgrade",
      );
    }
    const firstLaunch = enabling && !before.grandfatheredAt;
    const next = {
      enforced,
      limits,
      grandfatheredAt: firstLaunch ? new Date().toISOString() : before.grandfatheredAt,
    };

    const grandfathered = await prisma.$transaction(async (tx) => {
      await saveBillingSetting(tx, BILLING_SETTING_KEYS.usageLimits, next);
      const result = firstLaunch
        ? await entitlementGrantsService.grandfatherBasicMembers(
            { reason: "Basic subscriber when usage limits started" },
            actorId,
            tx,
          )
        : { granted: 0 };
      await writeBillingAudit(tx, {
        action: BILLING_AUDIT_ACTIONS.POLICY_CHANGED,
        actorId,
        details: { usageLimits: { before, after: next }, grandfathered: result.granted },
      });
      return result.granted;
    });
    invalidateBillingSettings();
    return { ...(await this.getUsageLimits()), grandfathered };
  },

  /** Everything support needs about one account's billing, without calling Stripe. */
  async getUserBilling(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        profileType: true,
        status: true,
        createdAt: true,
        profile: { select: { firstName: true, lastName: true, company: true } },
        subscription: true,
        entitlementGrants: { orderBy: { createdAt: "desc" } },
      },
    });
    if (!user) throw new NotFoundError("User not found");

    const [payments, audit, entitlements] = await Promise.all([
      prisma.payment.findMany({
        where: { userId },
        include: { advertisement: { select: { id: true, title: true } } },
        orderBy: [{ issuedAt: "desc" }, { id: "desc" }],
        take: 20,
      }),
      prisma.billingAuditLog.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      describeEntitlements({ id: user.id, role: user.role }),
    ]);

    const subscription = user.subscription;
    return {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        profileType: user.profileType,
        status: user.status,
        createdAt: user.createdAt,
        profile: user.profile,
      },
      subscription: subscription
        ? {
            ...serializeSubscription(subscription),
            stripeStatus: subscription.stripeStatus,
            stripeCustomerId: subscription.stripeCustomerId,
            stripeSubscriptionId: subscription.stripeSubscriptionId,
          }
        : null,
      entitlements,
      grants: user.entitlementGrants,
      payments: payments.map(serializePayment),
      audit,
    };
  },

  grant: (userId: string, input: GrantInput, actorId: string) =>
    entitlementGrantsService.grant(userId, input, actorId),

  revokeGrant: (userId: string, grantId: string, reason: string, actorId: string) =>
    entitlementGrantsService.revoke(userId, grantId, reason, actorId),

  grandfatherSuppliers: (input: { reason: string; expiresAt?: Date | null }, actorId: string) =>
    prisma.$transaction((tx) => entitlementGrantsService.grandfatherSuppliers(input, actorId, tx)),

  reconcile: (userId: string, actorId: string) => subscriptionsService.reconcile(userId, actorId),

  /** Billing records that need attention. Database only — no Stripe calls. */
  async listIssues() {
    const now = Date.now();
    const [pastDue, outOfSync, unsynced, paidWithoutStripe, webhookFailures, unpaidInvoices, anomalies] =
      await Promise.all([
        prisma.subscription.findMany({
          where: { status: SubscriptionStatus.PAST_DUE },
          select: userSummarySelect,
          orderBy: { updatedAt: "desc" },
          take: ISSUE_LIMIT,
        }),
        // Local status contradicts the last Stripe status we stored.
        prisma.subscription.findMany({
          where: {
            stripeSubscriptionId: { not: null },
            OR: [
              {
                stripeStatus: { in: ["active", "trialing"] },
                status: { in: [SubscriptionStatus.EXPIRED, SubscriptionStatus.PAST_DUE] },
              },
              {
                stripeStatus: { in: ["canceled", "unpaid", "paused", "past_due"] },
                status: SubscriptionStatus.ACTIVE,
              },
            ],
          },
          select: userSummarySelect,
          take: ISSUE_LIMIT,
        }),
        // Linked before Stripe statuses were stored; reconcile once to fill them in.
        prisma.subscription.findMany({
          where: { stripeSubscriptionId: { not: null }, stripeStatus: null },
          select: userSummarySelect,
          take: ISSUE_LIMIT,
        }),
        // Paid-looking rows with no Stripe subscription (seeded or manually edited).
        prisma.subscription.findMany({
          where: {
            stripeSubscriptionId: null,
            status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.CANCELLED] },
            plan: { not: "FREE" },
          },
          select: userSummarySelect,
          take: ISSUE_LIMIT,
        }),
        prisma.stripeWebhookEvent.findMany({
          where: {
            OR: [
              { processingStatus: "FAILED" },
              {
                processingStatus: "PROCESSING",
                lastAttemptAt: { lt: new Date(now - 10 * 60 * 1000) },
              },
            ],
          },
          select: {
            stripeEventId: true,
            eventType: true,
            processingStatus: true,
            attemptCount: true,
            lastError: true,
            receivedAt: true,
            lastAttemptAt: true,
          },
          orderBy: { receivedAt: "desc" },
          take: ISSUE_LIMIT,
        }),
        prisma.payment.findMany({
          where: {
            kind: PaymentKind.SUBSCRIPTION,
            status: { in: [PaymentStatus.OPEN, PaymentStatus.FAILED, PaymentStatus.UNCOLLECTIBLE] },
            issuedAt: { lt: new Date(now - 7 * DAY_MS) },
          },
          select: {
            id: true,
            userId: true,
            status: true,
            amount: true,
            currency: true,
            invoiceNumber: true,
            issuedAt: true,
          },
          orderBy: { issuedAt: "desc" },
          take: ISSUE_LIMIT,
        }),
        prisma.billingAuditLog.findMany({
          where: {
            action: {
              in: [
                BILLING_AUDIT_ACTIONS.DUPLICATE_STRIPE_SUBSCRIPTION,
                BILLING_AUDIT_ACTIONS.STRIPE_CUSTOMER_MISMATCH,
              ],
            },
            createdAt: { gte: new Date(now - 30 * DAY_MS) },
          },
          orderBy: { createdAt: "desc" },
          take: ISSUE_LIMIT,
        }),
      ]);

    return {
      pastDue,
      outOfSync,
      unsynced,
      paidWithoutStripe,
      webhookFailures,
      unpaidInvoices: unpaidInvoices.map((payment) => ({
        ...payment,
        amount: payment.amount / 100,
      })),
      anomalies,
    };
  },
};
