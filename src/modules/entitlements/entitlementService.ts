import { Role } from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { deriveSubscriptionState } from "@/modules/user/subscriptions/subscriptionLifecycle";
import { planForSubscription } from "@/modules/user/subscriptions/planCatalogue";
import { FEATURE_CATALOG, type FeatureKey } from "./featureCatalog";
import {
  DEFAULT_POLICY_CONFIG,
  evaluateFeatureAccess,
  isGrantActive,
  summarizeEntitlements,
  type AccessDecision,
  type EntitlementSubject,
} from "./entitlementPolicy";
import { getPolicyConfig } from "./entitlementSettings";

type Principal = { id: string; role: Role };

const grantSelect = {
  kind: true,
  startsAt: true,
  expiresAt: true,
  revokedAt: true,
} as const;

/**
 * Subject for one principal. The role comes from the verified access token,
 * like every other authorization check. Admins need no database read.
 */
export async function loadSubject(principal: Principal): Promise<EntitlementSubject> {
  if (principal.role === Role.ADMIN) {
    return { role: principal.role, subscription: null, grants: [] };
  }
  const subscription = await prisma.subscription.findUnique({
    where: { userId: principal.id },
  });
  return { role: principal.role, subscription };
}

/** Adds grants and profile type to a subject (in place). */
export async function loadGrants(userId: string, subject: EntitlementSubject) {
  if (subject.grants) return subject;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      profileType: true,
      entitlementGrants: { where: { revokedAt: null }, select: grantSelect },
    },
  });
  subject.profileType = user?.profileType ?? null;
  subject.grants = user?.entitlementGrants ?? [];
  return subject;
}

/**
 * Decide one feature for one principal. The cheap path (subscription only)
 * answers most requests; grants and the admin policy can only widen access,
 * so they are loaded only after a denial.
 */
export async function decideFeature(
  principal: Principal,
  feature: FeatureKey,
  subject?: EntitlementSubject,
): Promise<AccessDecision> {
  const resolved = subject ?? (await loadSubject(principal));
  if (resolved.role === Role.ADMIN) {
    return evaluateFeatureAccess(resolved, feature, DEFAULT_POLICY_CONFIG);
  }

  const firstConfig =
    resolved.role === Role.SUPPLIER ? await getPolicyConfig() : DEFAULT_POLICY_CONFIG;
  const first = evaluateFeatureAccess(resolved, feature, firstConfig);
  if (first.allowed) return first;

  await loadGrants(principal.id, resolved);
  return evaluateFeatureAccess(resolved, feature, await getPolicyConfig());
}

/** Full entitlement snapshot for a user (own account view and admin view). */
export async function describeEntitlements(principal: Principal) {
  const subject = await loadSubject(principal);
  if (principal.role !== Role.ADMIN) await loadGrants(principal.id, subject);
  const config = await getPolicyConfig();
  const now = new Date();
  const decisions = summarizeEntitlements(subject, config, now);
  const subscription = subject.subscription;
  const derived = subscription ? deriveSubscriptionState(subscription, now) : null;
  const plan = subscription ? planForSubscription(subscription) : undefined;

  return {
    role: subject.role,
    profileType: subject.profileType ?? null,
    subscription: subscription
      ? {
          productFamily: subscription.productFamily,
          planCode: plan?.code ?? null,
          tier: plan?.tier ?? null,
          status: derived!.status,
          isActive: derived!.isActive,
          accessEndsAt: derived!.accessEndsAt,
        }
      : null,
    activeGrants: (subject.grants ?? [])
      .filter((grant) => isGrantActive(grant, now))
      .map((grant) => ({ kind: grant.kind, expiresAt: grant.expiresAt })),
    supplierPlanEnforcement: config.supplierPlanEnforcement,
    features: FEATURE_CATALOG.map((item) => {
      const decision = decisions[item.key];
      return {
        key: item.key,
        label: item.label,
        allowed: decision.allowed,
        ...(decision.allowed ? { source: decision.source } : { code: decision.code }),
      };
    }),
  };
}
