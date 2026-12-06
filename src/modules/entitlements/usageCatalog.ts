import { FEATURES, type FeatureKey } from "./featureCatalog";

/**
 * Countable monthly actions a plan tier can cap. Each metric belongs to a
 * gated feature (a limit only makes sense for something the tier can use) and
 * is counted from rows the platform already stores, so no usage table exists.
 *
 * Only actions that leave a per-user record can be metered here. Marketplace
 * and surplus enquiries are stored only as a notification to the recipient, and
 * messages and connection requests are rate-limited elsewhere; capping those
 * needs a product decision first (see the usage-limit decisions in the
 * integration audit).
 */
export const USAGE_METRICS = {
  FEED_POSTS: "feed.posts",
  FEED_COMMENTS: "feed.comments",
  MARKETPLACE_LISTINGS: "marketplace.listings",
  RECRUITMENT_JOBS: "recruitment.jobs",
  RECRUITMENT_APPLICATIONS: "recruitment.applications",
  SURPLUS_LISTINGS: "surplus.listings",
  GENERAL_POSTS: "general.posts",
} as const;

export type UsageMetricKey = (typeof USAGE_METRICS)[keyof typeof USAGE_METRICS];

export type UsageMetricDefinition = {
  key: UsageMetricKey;
  label: string;
  /** The gated feature whose use this metric counts. */
  feature: FeatureKey;
};

export const USAGE_METRIC_CATALOG: readonly UsageMetricDefinition[] = [
  { key: USAGE_METRICS.FEED_POSTS, label: "Feed posts per month", feature: FEATURES.FEED_PARTICIPATE },
  { key: USAGE_METRICS.FEED_COMMENTS, label: "Feed comments per month", feature: FEATURES.FEED_PARTICIPATE },
  { key: USAGE_METRICS.MARKETPLACE_LISTINGS, label: "Marketplace listings created per month", feature: FEATURES.MARKETPLACE_SELL },
  { key: USAGE_METRICS.RECRUITMENT_JOBS, label: "Job posts per month", feature: FEATURES.RECRUITMENT_POST },
  { key: USAGE_METRICS.RECRUITMENT_APPLICATIONS, label: "Job applications per month", feature: FEATURES.RECRUITMENT_APPLY },
  { key: USAGE_METRICS.SURPLUS_LISTINGS, label: "Surplus listings created per month", feature: FEATURES.SURPLUS_PUBLISH },
  { key: USAGE_METRICS.GENERAL_POSTS, label: "General posts per month", feature: FEATURES.GENERAL_PUBLISH },
];

export const USAGE_METRIC_KEYS = USAGE_METRIC_CATALOG.map((item) => item.key) as [
  UsageMetricKey,
  ...UsageMetricKey[],
];

export const isUsageMetricKey = (value: unknown): value is UsageMetricKey =>
  typeof value === "string" && (USAGE_METRIC_KEYS as string[]).includes(value);

export const usageMetricDefinition = (key: UsageMetricKey): UsageMetricDefinition =>
  USAGE_METRIC_CATALOG.find((item) => item.key === key)!;
