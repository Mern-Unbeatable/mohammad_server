import { Prisma } from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { logger } from "@/config/logger";
import { SUBSCRIPTION_PLANS } from "@/modules/user/subscriptions/planCatalogue";
import { isFeatureKey } from "./featureCatalog";
import { DEFAULT_POLICY_CONFIG, type EntitlementPolicyConfig } from "./entitlementPolicy";
import { normalizeUsageConfig } from "./usagePolicy";

/** AppSetting keys owned by the billing module; only writable through /admin/subscriptions. */
export const BILLING_SETTING_KEYS = {
  entitlementPolicy: "subscription_entitlement_policy",
  planAvailability: "subscription_plan_availability",
  usageLimits: "subscription_usage_limits",
} as const;

export const isBillingSettingKey = (key: string) =>
  (Object.values(BILLING_SETTING_KEYS) as string[]).includes(key);

/** Settings are read on gated requests; a short cache keeps that off the database. */
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { value: unknown; loadedAt: number }>();

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const normalizePolicyConfig = (raw: unknown): EntitlementPolicyConfig => {
  const saved = asRecord(raw);
  const features = Array.isArray(saved.professionalFreeFeatures)
    ? [...new Set(saved.professionalFreeFeatures.filter(isFeatureKey))]
    : DEFAULT_POLICY_CONFIG.professionalFreeFeatures;
  return {
    professionalFreeFeatures: features,
    supplierPlanEnforcement: saved.supplierPlanEnforcement === true,
  };
};

/** Plan code → enabled. Plans missing from the setting are enabled. */
export const normalizePlanAvailability = (raw: unknown): Record<string, boolean> => {
  const saved = asRecord(raw);
  return Object.fromEntries(
    SUBSCRIPTION_PLANS.map((plan) => [plan.code, saved[plan.code] !== false]),
  );
};

async function readCached<T>(key: string, normalize: (raw: unknown) => T): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.loadedAt < CACHE_TTL_MS) return hit.value as T;
  try {
    const row = await prisma.appSetting.findUnique({ where: { key } });
    const value = normalize(row?.value ?? null);
    cache.set(key, { value, loadedAt: Date.now() });
    return value;
  } catch (err) {
    // Fall back to the last good value, else to defaults (the pre-existing access rules).
    logger.error({ err, key }, "Billing setting read failed; using last known value");
    return hit ? (hit.value as T) : normalize(null);
  }
}

export const getPolicyConfig = () =>
  readCached(BILLING_SETTING_KEYS.entitlementPolicy, normalizePolicyConfig);

export const getUsageConfig = () =>
  readCached(BILLING_SETTING_KEYS.usageLimits, normalizeUsageConfig);

export const getPlanAvailability = () =>
  readCached(BILLING_SETTING_KEYS.planAvailability, normalizePlanAvailability);

type SettingsClient = {
  appSetting: {
    upsert: (args: {
      where: { key: string };
      create: { key: string; value: Prisma.InputJsonValue };
      update: { value: Prisma.InputJsonValue };
    }) => PromiseLike<unknown>;
  };
};

export async function saveBillingSetting(
  client: SettingsClient,
  key: (typeof BILLING_SETTING_KEYS)[keyof typeof BILLING_SETTING_KEYS],
  value: Prisma.InputJsonValue,
) {
  await client.appSetting.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });
}

export const invalidateBillingSettings = () => cache.clear();
