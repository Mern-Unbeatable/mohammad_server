import {
  EntitlementGrantKind,
  ProfileType,
  Role,
  Subscription,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";
import { deriveSubscriptionState } from "@/modules/user/subscriptions/subscriptionLifecycle";
import {
  planForSubscription,
  TIER_RANK,
  type PlanTier,
} from "@/modules/user/subscriptions/planCatalogue";
import {
  FEATURES,
  FEATURE_KEYS,
  featureDefinition,
  type FeatureKey,
} from "./featureCatalog";

/**
 * Features every authenticated member keeps when trial/paid access is inactive
 * (expired, past due, cancelled after period end, or missing subscription).
 * Paid modules stay outside this set and continue to require a live plan.
 */
export const COMMUNITY_FEATURE_KEYS = [
  FEATURES.FEED_READ,
  FEATURES.FEED_PARTICIPATE,
  FEATURES.CONTACTS_MANAGE,
  FEATURES.MESSAGING_USE,
] as const satisfies readonly FeatureKey[];

const COMMUNITY_FEATURE_SET = new Set<string>(COMMUNITY_FEATURE_KEYS);

export const isCommunityFeature = (feature: FeatureKey) =>
  COMMUNITY_FEATURE_SET.has(feature);

export type GrantSnapshot = {
  kind: EntitlementGrantKind;
  startsAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
};

export type EntitlementSubject = {
  role: Role;
  profileType?: ProfileType | null;
  subscription: Subscription | null;
  /**
   * Undefined until loaded. A missing grant can never turn a denial into an
   * allow, so callers may evaluate without grants first and load them only
   * when the answer is "denied".
   */
  grants?: GrantSnapshot[];
};

/** Admin-managed policy switches (AppSetting `subscription_entitlement_policy`). */
export type EntitlementPolicyConfig = {
  /** Features verified professionals get for free. Empty until the client confirms the list. */
  professionalFreeFeatures: FeatureKey[];
  /** When false, SUPPLIER accounts keep their historical full bypass. */
  supplierPlanEnforcement: boolean;
};

export const DEFAULT_POLICY_CONFIG: EntitlementPolicyConfig = {
  professionalFreeFeatures: [],
  supplierPlanEnforcement: false,
};

export type AccessSource =
  | "ADMIN"
  | "TRIAL"
  | "SUBSCRIPTION"
  | "COMPLIMENTARY_GRANT"
  | "PROFESSIONAL_GRANT"
  | "SUPPLIER_ROLE"
  | "SUPPLIER_PLAN"
  | "SUPPLIER_GRANDFATHERED"
  | "COMMUNITY_BASE";

export type DenialCode =
  | "SUBSCRIPTION_REQUIRED"
  | "SUPPLIER_PLAN_REQUIRED"
  | "PLAN_UPGRADE_REQUIRED";

export type AccessDecision =
  | { allowed: true; source: AccessSource }
  | { allowed: false; code: DenialCode };

const allow = (source: AccessSource): AccessDecision => ({ allowed: true, source });
const deny = (code: DenialCode): AccessDecision => ({ allowed: false, code });

export const isGrantActive = (grant: GrantSnapshot, now = new Date()) =>
  !grant.revokedAt &&
  grant.startsAt.getTime() <= now.getTime() &&
  (!grant.expiresAt || grant.expiresAt.getTime() > now.getTime());

export const hasActiveGrant = (
  subject: EntitlementSubject,
  kind: EntitlementGrantKind,
  now: Date,
) => subject.grants?.some((g) => g.kind === kind && isGrantActive(g, now)) ?? false;

/**
 * Access a stored subscription gives for one product family, or null. Trials
 * are a member concept and count as the BASIC tier; a supplier needs a paid
 * supplier plan. PAST_DUE and EXPIRED rows give nothing.
 */
export function subscriptionAccess(
  subscription: Subscription | null,
  family: SubscriptionProductFamily,
  now = new Date(),
): { tier: PlanTier; source: "TRIAL" | "SUBSCRIPTION" } | null {
  if (!subscription) return null;
  const rowFamily = subscription.productFamily ?? SubscriptionProductFamily.MEMBER;
  if (rowFamily !== family) return null;

  const derived = deriveSubscriptionState(subscription, now);
  if (!derived.isActive) return null;

  if (derived.status === SubscriptionStatus.TRIAL) {
    return family === SubscriptionProductFamily.MEMBER
      ? { tier: "BASIC", source: "TRIAL" }
      : null;
  }
  return { tier: planForSubscription(subscription)?.tier ?? "BASIC", source: "SUBSCRIPTION" };
}

/**
 * Member access with grandfathering applied: a paid Basic plan counts as
 * Standard while the account holds a MEMBER_GRANDFATHERED grant. Trials are
 * never lifted. Grants must be loaded for the lift to apply.
 */
export function memberAccess(subject: EntitlementSubject, now = new Date()) {
  const access = subscriptionAccess(subject.subscription, SubscriptionProductFamily.MEMBER, now);
  if (
    access?.source === "SUBSCRIPTION" &&
    access.tier === "BASIC" &&
    hasActiveGrant(subject, EntitlementGrantKind.MEMBER_GRANDFATHERED, now)
  ) {
    return { ...access, tier: "STANDARD" as PlanTier };
  }
  return access;
}

/** The single access decision used by every gated route. Pure. */
export function evaluateFeatureAccess(
  subject: EntitlementSubject,
  feature: FeatureKey,
  config: EntitlementPolicyConfig,
  now = new Date(),
): AccessDecision {
  if (subject.role === Role.ADMIN) return allow("ADMIN");

  if (subject.role === Role.SUPPLIER) {
    if (!config.supplierPlanEnforcement) return allow("SUPPLIER_ROLE");
    if (hasActiveGrant(subject, EntitlementGrantKind.COMPLIMENTARY, now)) {
      return allow("COMPLIMENTARY_GRANT");
    }
    if (hasActiveGrant(subject, EntitlementGrantKind.SUPPLIER_GRANDFATHERED, now)) {
      return allow("SUPPLIER_GRANDFATHERED");
    }
    // No per-tier supplier benefits are approved yet: any live supplier plan qualifies.
    return subscriptionAccess(subject.subscription, SubscriptionProductFamily.SUPPLIER, now)
      ? allow("SUPPLIER_PLAN")
      : deny("SUPPLIER_PLAN_REQUIRED");
  }

  if (hasActiveGrant(subject, EntitlementGrantKind.COMPLIMENTARY, now)) {
    return allow("COMPLIMENTARY_GRANT");
  }

  let upgradeNeeded = false;
  const access = memberAccess(subject, now);
  if (access) {
    if (TIER_RANK[access.tier] >= TIER_RANK[featureDefinition(feature).minimumTier]) {
      return allow(access.source);
    }
    upgradeNeeded = true;
  }

  // Free professional access needs an admin-issued grant: profileType alone is self-declared at signup.
  if (
    subject.profileType === ProfileType.PROFESSIONAL &&
    hasActiveGrant(subject, EntitlementGrantKind.PROFESSIONAL_FREE, now) &&
    config.professionalFreeFeatures.includes(feature)
  ) {
    return allow("PROFESSIONAL_GRANT");
  }

  // Community wall, contacts and messaging stay available without a live plan.
  // Do not widen this set to marketplace, recruitment, surplus, search or general.publish.
  if (subject.role === Role.USER && isCommunityFeature(feature)) {
    return allow("COMMUNITY_BASE");
  }

  return deny(upgradeNeeded ? "PLAN_UPGRADE_REQUIRED" : "SUBSCRIPTION_REQUIRED");
}

/** Every feature's decision for one subject, for the entitlements API. */
export function summarizeEntitlements(
  subject: EntitlementSubject,
  config: EntitlementPolicyConfig,
  now = new Date(),
) {
  return Object.fromEntries(
    FEATURE_KEYS.map((key) => [key, evaluateFeatureAccess(subject, key, config, now)]),
  ) as Record<FeatureKey, AccessDecision>;
}
