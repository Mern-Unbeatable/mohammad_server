import { EntitlementGrantKind, Role } from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { hasActiveGrant } from "./entitlementPolicy";
import { loadGrants, loadSubject } from "./entitlementService";
import type { EntitlementSubject } from "./entitlementPolicy";
import { getUsageConfig } from "./entitlementSettings";
import { USAGE_METRIC_CATALOG, USAGE_METRICS, type UsageMetricKey } from "./usageCatalog";
import {
  cappedTier,
  evaluateUsage,
  usageLimitFor,
  usageWindow,
  type UsageDecision,
} from "./usagePolicy";

type Principal = { id: string; role: Role };
type Window = { start: Date; resetsAt: Date };

/**
 * Rows the user created in the window. Counted from the content tables, so a
 * deleted item stops counting: the cap limits what a member keeps creating, it
 * is not an immutable ledger. (A ledger would need a usage table.)
 */
const COUNTERS: Record<UsageMetricKey, (userId: string, window: Window) => Promise<number>> = {
  [USAGE_METRICS.FEED_POSTS]: (userId, w) =>
    prisma.feedPost.count({
      where: { authorId: userId, isRepost: false, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
  [USAGE_METRICS.FEED_COMMENTS]: (userId, w) =>
    prisma.feedComment.count({
      where: { authorId: userId, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
  [USAGE_METRICS.MARKETPLACE_LISTINGS]: (userId, w) =>
    prisma.listing.count({
      where: { sellerId: userId, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
  [USAGE_METRICS.RECRUITMENT_JOBS]: (userId, w) =>
    prisma.job.count({
      where: { ownerId: userId, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
  [USAGE_METRICS.RECRUITMENT_APPLICATIONS]: (userId, w) =>
    prisma.jobApplication.count({
      where: { applicantId: userId, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
  [USAGE_METRICS.SURPLUS_LISTINGS]: (userId, w) =>
    prisma.surplusListing.count({
      where: { ownerId: userId, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
  [USAGE_METRICS.GENERAL_POSTS]: (userId, w) =>
    prisma.generalPost.count({
      where: { authorId: userId, createdAt: { gte: w.start, lt: w.resetsAt } },
    }),
};

export const countUsage = (metric: UsageMetricKey, userId: string, window = usageWindow()) =>
  COUNTERS[metric](userId, window);

/**
 * Tier whose caps apply to this principal, or null when none do. Reads the
 * subscription already on the subject; grants are loaded only when the
 * subject has a plan, since a complimentary grant exempts it.
 */
async function applicableTier(principal: Principal, subject: EntitlementSubject, now: Date) {
  if (cappedTier(subject, false, now) === null) return null;
  await loadGrants(principal.id, subject);
  const complimentary = hasActiveGrant(subject, EntitlementGrantKind.COMPLIMENTARY, now);
  return cappedTier(subject, complimentary, now);
}

/**
 * Decide whether one more use of `metric` is allowed this month. Returns
 * allowed without any query while enforcement is off (the default), for
 * exempt accounts, and for tiers with no cap on the metric.
 */
export async function decideUsage(
  principal: Principal,
  metric: UsageMetricKey,
  subject?: EntitlementSubject,
  now = new Date(),
): Promise<UsageDecision> {
  const config = await getUsageConfig();
  if (!config.enforced || principal.role !== Role.USER) return { allowed: true };

  const resolved = subject ?? (await loadSubject(principal));
  // Cheap pre-check on the stored plan so grants are only read when a cap exists.
  const preTier = cappedTier(resolved, false, now);
  if (preTier === null || usageLimitFor(config, preTier, metric) === null) return { allowed: true };

  const tier = await applicableTier(principal, resolved, now);
  if (tier === null) return { allowed: true };
  const limit = usageLimitFor(config, tier, metric);
  if (limit === null) return { allowed: true };

  const window = usageWindow(now);
  const used = await countUsage(metric, principal.id, window);
  return evaluateUsage(metric, limit, used, window.resetsAt);
}

/** The principal's monthly allowances and usage, for the entitlements API. */
export async function describeUsage(principal: Principal, subject?: EntitlementSubject, now = new Date()) {
  const config = await getUsageConfig();
  const empty = { enforced: false, period: "month" as const, resetsAt: null as Date | null, metrics: [] };
  if (!config.enforced || principal.role !== Role.USER) return empty;

  const resolved = subject ?? (await loadSubject(principal));
  const tier = await applicableTier(principal, resolved, now);
  if (tier === null) return empty;

  const window = usageWindow(now);
  const metrics = await Promise.all(
    USAGE_METRIC_CATALOG.map(async (item) => {
      const limit = usageLimitFor(config, tier, item.key);
      const used = limit === null ? null : await countUsage(item.key, principal.id, window);
      return {
        key: item.key,
        label: item.label,
        feature: item.feature,
        limit,
        used,
        remaining: limit === null || used === null ? null : Math.max(0, limit - used),
      };
    }),
  );
  return { enforced: true, period: "month" as const, resetsAt: window.resetsAt, metrics };
}
