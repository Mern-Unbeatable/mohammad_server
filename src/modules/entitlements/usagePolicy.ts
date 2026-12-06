import { EntitlementGrantKind, Role } from "@prisma/client";
import type { PlanTier } from "@/modules/user/subscriptions/planCatalogue";
import { TIER_RANK } from "@/modules/user/subscriptions/planCatalogue";
import { hasActiveGrant, memberAccess, type EntitlementSubject } from "./entitlementPolicy";
import { isUsageMetricKey, USAGE_METRICS, type UsageMetricKey } from "./usageCatalog";

/**
 * Monthly caps per member tier. A tier or metric that is absent is unlimited.
 */
export type UsageLimits = Partial<Record<PlanTier, Partial<Record<UsageMetricKey, number>>>>;

/**
 * Client-approved monthly caps (2026-12-06): Standard differs from Basic only
 * by these higher limits. Premium has no approved limits, so it is uncapped.
 * Used until an admin saves different limits.
 */
export const APPROVED_USAGE_LIMITS: UsageLimits = {
  BASIC: {
    [USAGE_METRICS.FEED_POSTS]: 30,
    [USAGE_METRICS.FEED_COMMENTS]: 150,
    [USAGE_METRICS.MARKETPLACE_LISTINGS]: 5,
    [USAGE_METRICS.RECRUITMENT_JOBS]: 2,
    [USAGE_METRICS.RECRUITMENT_APPLICATIONS]: 20,
    [USAGE_METRICS.SURPLUS_LISTINGS]: 5,
    [USAGE_METRICS.GENERAL_POSTS]: 3,
  },
  STANDARD: {
    [USAGE_METRICS.FEED_POSTS]: 100,
    [USAGE_METRICS.FEED_COMMENTS]: 500,
    [USAGE_METRICS.MARKETPLACE_LISTINGS]: 20,
    [USAGE_METRICS.RECRUITMENT_JOBS]: 10,
    [USAGE_METRICS.RECRUITMENT_APPLICATIONS]: 60,
    [USAGE_METRICS.SURPLUS_LISTINGS]: 25,
    [USAGE_METRICS.GENERAL_POSTS]: 15,
  },
};

/** Admin-managed usage policy (AppSetting `subscription_usage_limits`). */
export type UsageLimitConfig = {
  /**
   * Master switch. Off by default: no cap applies until an admin turns it on,
   * which is only allowed while a plan above Basic is on sale.
   */
  enforced: boolean;
  limits: UsageLimits;
  /**
   * When enforcement was first switched on and the Basic subscribers of that
   * moment were grandfathered. Set once, so switching off and on again never
   * grandfathers later subscribers.
   */
  grandfatheredAt: string | null;
};

export const DEFAULT_USAGE_CONFIG: UsageLimitConfig = {
  enforced: false,
  limits: APPROVED_USAGE_LIMITS,
  grandfatheredAt: null,
};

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

/** Saved limits replace the approved ones as a whole; an unsaved config uses the approved limits. */
export const normalizeUsageConfig = (raw: unknown): UsageLimitConfig => {
  const saved = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enforced: saved.enforced === true,
    limits: saved.limits === undefined ? structuredClone(APPROVED_USAGE_LIMITS) : normalizeUsageLimits(saved.limits),
    grandfatheredAt: typeof saved.grandfatheredAt === "string" ? saved.grandfatheredAt : null,
  };
};

/** Whether this tier, or one a grant could lift it to, caps the metric. */
export const capsAtOrAbove = (config: UsageLimitConfig, tier: PlanTier, metric: UsageMetricKey) =>
  TIERS.some((other) => TIER_RANK[other] >= TIER_RANK[tier] && usageLimitFor(config, other, metric) !== null);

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
 * a live trial or paid member plan are capped; a grandfathered Basic
 * subscriber is capped as Standard. Admins, suppliers (until supplier tiers
 * exist), accounts with no plan (grant-only access) and anyone holding a
 * complimentary grant are exempt. Grants must be loaded on the subject for the
 * exemption and the lift; callers load them only when a cap could apply.
 */
export function cappedTier(subject: EntitlementSubject, now = new Date()): PlanTier | null {
  if (subject.role !== Role.USER) return null;
  if (hasActiveGrant(subject, EntitlementGrantKind.COMPLIMENTARY, now)) return null;
  return memberAccess(subject, now)?.tier ?? null;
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
