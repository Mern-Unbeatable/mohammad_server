import { z } from "zod";
import { EntitlementGrantKind } from "@prisma/client";
import { FEATURE_KEYS } from "@/modules/entitlements/featureCatalog";
import { USAGE_METRIC_KEYS } from "@/modules/entitlements/usageCatalog";
import { MAX_USAGE_LIMIT } from "@/modules/entitlements/usagePolicy";

const id = z.string().trim().min(1).max(64);
const reason = z.string().trim().min(3).max(500);
const futureDate = z.coerce.date().nullable().optional();

export const planCodeParamSchema = z.object({ code: id });

export const userIdParamSchema = z.object({ userId: id });

export const grantParamSchema = z.object({ userId: id, grantId: id });

export const planAvailabilitySchema = z.object({ enabled: z.boolean() });

export const updatePolicySchema = z
  .object({
    professionalFreeFeatures: z.array(z.enum(FEATURE_KEYS)).optional(),
    supplierPlanEnforcement: z.boolean().optional(),
    /** When enforcement is switched on: grandfather current suppliers (default true). */
    grandfatherExistingSuppliers: z.boolean().optional(),
    grandfatherReason: reason.optional(),
    grandfatherUntil: futureDate,
  })
  .refine(
    (body) =>
      body.professionalFreeFeatures !== undefined ||
      body.supplierPlanEnforcement !== undefined,
    { message: "Nothing to update" },
  );

const usageLimit = z.number().int().min(0).max(MAX_USAGE_LIMIT).nullable();

/**
 * Partial update of the monthly usage caps. `limits` merges per tier and
 * metric; a `null` value removes a cap (unlimited). `enforced` is the master
 * switch and stays off until an admin sets it.
 */
export const updateUsageLimitsSchema = z
  .object({
    enforced: z.boolean().optional(),
    limits: z
      .record(z.enum(["BASIC", "STANDARD", "PREMIUM"]), z.record(z.enum(USAGE_METRIC_KEYS), usageLimit))
      .optional(),
  })
  .strict()
  .refine((body) => body.enforced !== undefined || body.limits !== undefined, {
    message: "Nothing to update",
  });

export const createGrantSchema = z.object({
  kind: z.nativeEnum(EntitlementGrantKind),
  reason,
  expiresAt: futureDate,
});

export const revokeGrantSchema = z.object({ reason });

export const grandfatherSuppliersSchema = z.object({
  reason,
  expiresAt: futureDate,
});

export type UpdatePolicyInput = z.infer<typeof updatePolicySchema>;
export type UpdateUsageLimitsInput = z.infer<typeof updateUsageLimitsSchema>;
