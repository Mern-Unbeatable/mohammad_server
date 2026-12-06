import { z } from "zod";
import { EntitlementGrantKind } from "@prisma/client";
import { FEATURE_KEYS } from "@/modules/entitlements/featureCatalog";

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
