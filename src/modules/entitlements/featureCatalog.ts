import type { PlanTier } from "@/modules/user/subscriptions/planCatalogue";

/**
 * Every subscription-gated backend action. Routes reference these keys via
 * `requireFeature`, so access rules live here rather than in route files.
 *
 * All features currently need the lowest paid tier (BASIC): the client has not
 * approved a per-tier feature matrix. Raising `minimumTier` for a feature is
 * the only change needed once it is.
 *
 * Community keys (`feed.*`, `contacts.manage`, `messaging.use`) are also listed
 * in `COMMUNITY_FEATURE_KEYS` so inactive members keep wall/contacts/chat access
 * via `evaluateFeatureAccess` without dropping `requireFeature` on those routes.
 */
export const FEATURES = {
  FEED_READ: "feed.read",
  FEED_PARTICIPATE: "feed.participate",
  MARKETPLACE_BROWSE: "marketplace.browse",
  MARKETPLACE_SELL: "marketplace.sell",
  MARKETPLACE_CONTACT: "marketplace.contact",
  RECRUITMENT_BROWSE: "recruitment.browse",
  RECRUITMENT_APPLY: "recruitment.apply",
  RECRUITMENT_POST: "recruitment.post",
  SEARCH_GLOBAL: "search.global",
  MESSAGING_USE: "messaging.use",
  CONTACTS_MANAGE: "contacts.manage",
  GENERAL_PUBLISH: "general.publish",
  SURPLUS_PUBLISH: "surplus.publish",
  SURPLUS_CONTACT: "surplus.contact",
} as const;

export type FeatureKey = (typeof FEATURES)[keyof typeof FEATURES];

export type FeatureDefinition = {
  key: FeatureKey;
  label: string;
  /** Lowest member plan tier that includes the feature. */
  minimumTier: PlanTier;
};

const feature = (key: FeatureKey, label: string): FeatureDefinition => ({
  key,
  label,
  minimumTier: "BASIC",
});

export const FEATURE_CATALOG: readonly FeatureDefinition[] = [
  feature(FEATURES.FEED_READ, "Read the professional feed"),
  feature(FEATURES.FEED_PARTICIPATE, "Post, comment, react and repost in the feed"),
  feature(FEATURES.MARKETPLACE_BROWSE, "Browse and save marketplace listings"),
  feature(FEATURES.MARKETPLACE_SELL, "Create and manage marketplace listings"),
  feature(FEATURES.MARKETPLACE_CONTACT, "Send marketplace enquiries"),
  feature(FEATURES.RECRUITMENT_BROWSE, "Browse job offers"),
  feature(FEATURES.RECRUITMENT_APPLY, "Apply for jobs and track applications"),
  feature(FEATURES.RECRUITMENT_POST, "Post jobs and review applicants"),
  feature(FEATURES.SEARCH_GLOBAL, "Global search"),
  feature(FEATURES.MESSAGING_USE, "Private and group messaging"),
  feature(FEATURES.CONTACTS_MANAGE, "Connections and contact requests"),
  feature(FEATURES.GENERAL_PUBLISH, "Publish news and documents in General"),
  feature(FEATURES.SURPLUS_PUBLISH, "Create, edit and import surplus listings"),
  feature(FEATURES.SURPLUS_CONTACT, "Send surplus enquiries"),
];

export const FEATURE_KEYS = FEATURE_CATALOG.map((item) => item.key) as [
  FeatureKey,
  ...FeatureKey[],
];

export const isFeatureKey = (value: unknown): value is FeatureKey =>
  typeof value === "string" && (FEATURE_KEYS as string[]).includes(value);

export const featureDefinition = (key: FeatureKey): FeatureDefinition =>
  FEATURE_CATALOG.find((item) => item.key === key)!;
