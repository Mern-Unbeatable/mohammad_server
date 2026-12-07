import { SubscriptionPlan, SubscriptionProductFamily } from "@prisma/client";

export type PlanTier = "BASIC" | "STANDARD" | "PREMIUM";

/**
 * How the catalogue amount relates to VAT. `UNCONFIRMED` means the client has
 * not said whether the amount includes VAT; Stripe Tax still computes VAT from
 * the Stripe Price's own tax behaviour, so this only affects display copy.
 */
export type VatTreatment = "EXCLUSIVE" | "INCLUSIVE" | "UNCONFIRMED";

export type PlanDefinition = {
  /** Stable code stored in `Subscription.planCode` and Stripe metadata. */
  code: string;
  /** Public id used by the existing plans API (`monthly`, `yearly`, …). */
  id: string;
  family: SubscriptionProductFamily;
  tier: PlanTier;
  /** Billing interval, stored in the legacy `Subscription.plan` column. */
  interval: typeof SubscriptionPlan.MONTHLY | typeof SubscriptionPlan.YEARLY;
  label: string;
  /** Display mirror of the Stripe Price amount, in cents. Stripe is authoritative. */
  price: number;
  currency: "eur";
  period: "month" | "year";
  billingCycle: "Monthly" | "Yearly";
  vat: VatTreatment;
  /** Environment variable holding this plan's Stripe Price ID. */
  priceEnvKey: string;
};

const monthly = {
  interval: SubscriptionPlan.MONTHLY,
  period: "month",
  billingCycle: "Monthly",
  currency: "eur",
} as const;

const yearly = {
  interval: SubscriptionPlan.YEARLY,
  period: "year",
  billingCycle: "Yearly",
  currency: "eur",
} as const;

/** Approved monthly member prices in cents, excluding VAT. */
export const MEMBER_MONTHLY_PRICES: Record<PlanTier, number> = {
  BASIC: 1999,
  STANDARD: 2999,
  PREMIUM: 3999,
};

/** A yearly plan costs twelve monthly payments: there is no yearly discount. */
export const yearlyPriceFor = (tier: PlanTier) => MEMBER_MONTHLY_PRICES[tier] * 12;

/**
 * Every recurring plan the platform can sell. A plan is only offered once its
 * Stripe Price ID is configured and an admin has not disabled it.
 *
 * MEMBER_MONTHLY / MEMBER_YEARLY are the original individual membership, the
 * client's "Basic" tier. Standard and Premium are the client's approved
 * tiers. Every tier is sold monthly and yearly, all prices excluding VAT, and
 * a yearly plan costs twelve monthly payments. Features are identical across
 * tiers; Standard differs by higher monthly usage limits (see
 * entitlements/usagePolicy.ts).
 *
 * Supplier plans (€39–€99/month range) are intentionally absent: final tier
 * prices and benefits are not confirmed. Add SUPPLIER entries here (with a
 * `STRIPE_PRICE_SUPPLIER_*` variable) once they are.
 */
export const SUBSCRIPTION_PLANS: readonly PlanDefinition[] = [
  {
    ...monthly,
    code: "MEMBER_MONTHLY",
    id: "monthly",
    family: SubscriptionProductFamily.MEMBER,
    tier: "BASIC",
    label: "Monthly",
    price: MEMBER_MONTHLY_PRICES.BASIC,
    vat: "EXCLUSIVE",
    priceEnvKey: "STRIPE_PRICE_MEMBER_BASIC_MONTHLY",
  },
  {
    ...yearly,
    code: "MEMBER_YEARLY",
    id: "yearly",
    family: SubscriptionProductFamily.MEMBER,
    tier: "BASIC",
    label: "Yearly",
    price: yearlyPriceFor("BASIC"),
    vat: "EXCLUSIVE",
    priceEnvKey: "STRIPE_PRICE_MEMBER_BASIC_YEARLY",
  },
  {
    ...monthly,
    code: "MEMBER_STANDARD_MONTHLY",
    id: "standard-monthly",
    family: SubscriptionProductFamily.MEMBER,
    tier: "STANDARD",
    label: "Standard",
    price: MEMBER_MONTHLY_PRICES.STANDARD,
    vat: "EXCLUSIVE",
    priceEnvKey: "STRIPE_PRICE_MEMBER_STANDARD_MONTHLY",
  },
  {
    ...yearly,
    code: "MEMBER_STANDARD_YEARLY",
    id: "standard-yearly",
    family: SubscriptionProductFamily.MEMBER,
    tier: "STANDARD",
    label: "Standard Yearly",
    price: yearlyPriceFor("STANDARD"),
    vat: "EXCLUSIVE",
    priceEnvKey: "STRIPE_PRICE_MEMBER_STANDARD_YEARLY",
  },
  {
    ...monthly,
    code: "MEMBER_PREMIUM_MONTHLY",
    id: "premium-monthly",
    family: SubscriptionProductFamily.MEMBER,
    tier: "PREMIUM",
    label: "Premium",
    price: MEMBER_MONTHLY_PRICES.PREMIUM,
    vat: "EXCLUSIVE",
    priceEnvKey: "STRIPE_PRICE_MEMBER_PREMIUM_MONTHLY",
  },
  {
    ...yearly,
    code: "MEMBER_PREMIUM_YEARLY",
    id: "premium-yearly",
    family: SubscriptionProductFamily.MEMBER,
    tier: "PREMIUM",
    label: "Premium Yearly",
    price: yearlyPriceFor("PREMIUM"),
    vat: "EXCLUSIVE",
    priceEnvKey: "STRIPE_PRICE_MEMBER_PREMIUM_YEARLY",
  },
];

export const TIER_RANK: Record<PlanTier, number> = {
  BASIC: 1,
  STANDARD: 2,
  PREMIUM: 3,
};

/** Codes of the original individual membership plans, keyed by billing interval. */
export const LEGACY_PLAN_CODES = {
  [SubscriptionPlan.MONTHLY]: "MEMBER_MONTHLY",
  [SubscriptionPlan.YEARLY]: "MEMBER_YEARLY",
} as const;

export const findPlan = (code: string | null | undefined) =>
  code ? SUBSCRIPTION_PLANS.find((plan) => plan.code === code) : undefined;

/** Plan for a stored row: its plan code, or the legacy interval for older rows. */
export const planForSubscription = (row: {
  planCode?: string | null;
  plan: SubscriptionPlan;
}) =>
  findPlan(row.planCode) ??
  (row.plan === SubscriptionPlan.MONTHLY || row.plan === SubscriptionPlan.YEARLY
    ? findPlan(LEGACY_PLAN_CODES[row.plan])
    : undefined);

/** VAT rate the client confirmed for membership prices. */
export const VAT_RATE_PERCENT = 21;

/**
 * VAT-inclusive display amount in cents, or null when the plan's VAT basis is
 * unconfirmed. Rounded per invoice line like Stripe Tax, so it matches what
 * Checkout charges at 21%. Stripe Tax stays authoritative: customers it taxes
 * at another rate (or not at all, e.g. EU reverse charge) pay a different total.
 */
export const vatInclusivePrice = (plan: PlanDefinition): number | null => {
  if (plan.vat === "INCLUSIVE") return plan.price;
  if (plan.vat !== "EXCLUSIVE") return null;
  return plan.price + Math.round((plan.price * VAT_RATE_PERCENT) / 100);
};

/** Yearly-normalised amount, used to tell an upgrade from a downgrade. */
export const annualisedPrice = (plan: PlanDefinition) =>
  plan.period === "year" ? plan.price : plan.price * 12;

/** Legacy shape consumed by `GET /subscriptions/plans` and admin pricing defaults. */
export const PLAN_CATALOGUE = SUBSCRIPTION_PLANS.filter(
  (plan) => plan.code === "MEMBER_MONTHLY" || plan.code === "MEMBER_YEARLY",
).map(({ id, interval, label, price, period, billingCycle }) => ({
  id,
  plan: interval,
  label,
  price,
  period,
  billingCycle,
}));

export const MEMBERSHIP_FEATURES = [
  "Full professional profile setup",
  "Unlimited connections",
  "Professional feed — posts, questions, information",
  "Private & group messaging",
  // "Audio calls with contacts",
  "Lab Marketplace — buy, sell & exchange equipment",
  "Recruitment — browse & apply for jobs",
  "General — events, training, news & documents",
  "Global search across the entire network",
  "Notification centre",
];
