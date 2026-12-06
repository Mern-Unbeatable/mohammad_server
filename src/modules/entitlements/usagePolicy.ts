import { Role, SubscriptionProductFamily } from "@prisma/client";
import type { PlanTier } from "@/modules/user/subscriptions/planCatalogue";
import { TIER_RANK } from "@/modules/user/subscriptions/planCatalogue";
import { subscriptionAccess, type EntitlementSubject } from "./entitlementPolicy";
import { isUsageMetricKey, type UsageMetricKey } from "./usageCatalog";

/**
 * Monthly caps per member tier. A tier or metric that is absent is unlimited,
 * so an empty config changes nothing.
 */
export type UsageLimits = Partial<Record<PlanTier, Partial<Record<UsageMetricKey, number>>>>;

/** Admin-managed usage policy (AppSetting `subscription_usage_limits`). */
export type UsageLimitConfig = {
  /**
   * Master switch. Off by default: no cap applies, whatever `limits` holds,
   * until an admin turns it on after the limits are approved.
   */
  enforced: boolean;
  limits: UsageLimits;
};

export const DEFAULT_USAGE_CONFIG: UsageLimitConfig = { enforced: false, limits: {} };

export const MAX_USAGE_LIMIT = 1_000_000;

const TIERS = Object.keys(TIER_RANK) as PlanTier[];

/** Keeps only known tiers and metrics with a whole, non-negative limit. */
export const normalizeUsageLimits = (raw: unknown): UsageLimits => {
  const limits: UsageLimits = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return limits;
  for (const tier of TIERS) {
    const saved = (raw as Record<string, unknown>)[tier];
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) continue;
    const metrics: Partial<Record<UsageMetricKey, number>> = {};
    for (const [key, value] of Object.entries(saved)) {
      if (
        isUsageMetricKey(key) &&
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= MAX_USAGE_LIMIT
      ) {
        metrics[key] = value;
      }
    }
    if (Object.keys(metrics).length) limits[tier] = metrics;
  }
  return limits;
};

export const normalizeUsageConfig = (raw: unknown): UsageLimitConfig => {
  const saved = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return { enforced: saved.enforced === true, limits: normalizeUsageLimits(saved.limits) };
};

/** Cap for a tier and metric, or null when unlimited. */
export const usageLimitFor = (
  config: UsageLimitConfig,
  tier: PlanTier,
  metric: UsageMetricKey,
): number | null => config.limits[tier]?.[metric] ?? null;

/** Calendar month in UTC: counting starts on the 1st and the allowance renews on the 1st of the next month. */
export const usageWindow = (now = new Date()) => ({
  start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
  resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
});

/**
 * Tier whose caps apply to this subject, or null when none do. Only members on
 * a live trial or paid member plan are capped. Admins, suppliers (until
 * supplier tiers exist), accounts with no plan (grant-only access) and anyone
 * holding a complimentary grant are exempt. Grants must be loaded for the
 * complimentary check; callers load them only when a cap could apply.
 */
export function cappedTier(
  subject: EntitlementSubject,
  hasComplimentaryGrant: boolean,
  now = new Date(),
): PlanTier | null {
  if (subject.role !== Role.USER) return null;
  if (hasComplimentaryGrant) return null;
  return subscriptionAccess(subject.subscription, SubscriptionProductFamily.MEMBER, now)?.tier ?? null;
}

export type UsageDecision =
  | { allowed: true }
  | { allowed: false; metric: UsageMetricKey; limit: number; used: number; resetsAt: Date };

export const evaluateUsage = (
  metric: UsageMetricKey,
  limit: number | null,
  used: number,
  resetsAt: Date,
): UsageDecision =>
  limit === null || used < limit ? { allowed: true } : { allowed: false, metric, limit, used, resetsAt };
