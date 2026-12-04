import { z } from "zod";
import { paginationQuerySchema } from "@/shared/http/pagination";

const KINDS = ["OFFERING", "LOOKING_FOR"] as const;
const PRICING = ["FREE", "PAID"] as const;
const STATUSES = ["ACTIVE", "EXPIRED", "FULFILLED", "REMOVED"] as const;
/** Owner may fulfill, soft-remove, or restore from trash (ACTIVE). */
const OWNER_STATUSES = ["ACTIVE", "FULFILLED", "REMOVED"] as const;

const expiresAtSchema = z
  .union([
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    z.string().datetime({ offset: true }),
    z.coerce.date(),
  ])
  .optional()
  .nullable();

const supplierReferenceSchema = z
  .string()
  .trim()
  .min(1, "Supplier reference is required")
  .max(100);

const listingBodyBase = z.object({
  supplierReference: supplierReferenceSchema,
  kind: z.enum(KINDS),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).optional().nullable(),
  quantity: z.coerce.number().int().positive().max(1_000_000),
  expiresAt: expiresAtSchema,
  pricingType: z.enum(PRICING),
  /** Euros from the client; converted to cents in the service. */
  price: z.coerce.number().positive().max(1_000_000).optional().nullable(),
});

const refinePricingAndExpiry = (
  value: {
    kind: (typeof KINDS)[number];
    pricingType: (typeof PRICING)[number];
    price?: number | null;
    expiresAt?: Date | string | null;
  },
  ctx: z.RefinementCtx,
) => {
  if (value.pricingType === "FREE" && value.price != null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Free listings cannot include a price",
      path: ["price"],
    });
  }
  if (value.pricingType === "PAID" && (value.price == null || value.price <= 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Paid listings require a price greater than zero",
      path: ["price"],
    });
  }
  if (value.kind === "OFFERING" && (value.expiresAt == null || value.expiresAt === "")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Offering listings require an expiry date",
      path: ["expiresAt"],
    });
  }
};

export const createSurplusSchema = listingBodyBase.superRefine(refinePricingAndExpiry);

export const updateSurplusSchema = listingBodyBase
  .partial()
  .extend({
    status: z.enum(OWNER_STATUSES).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.pricingType !== undefined || value.price !== undefined) {
      const pricingType = value.pricingType ?? (value.price != null ? "PAID" : undefined);
      if (pricingType === "FREE" && value.price != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Free listings cannot include a price",
          path: ["price"],
        });
      }
      if (pricingType === "PAID" && value.price != null && value.price <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Paid listings require a price greater than zero",
          path: ["price"],
        });
      }
    }
    if (
      value.kind === "OFFERING" &&
      value.expiresAt !== undefined &&
      (value.expiresAt == null || value.expiresAt === "")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Offering listings require an expiry date",
        path: ["expiresAt"],
      });
    }
  });

export const surplusListQuerySchema = paginationQuerySchema.extend({
  kind: z.enum(KINDS).optional(),
  pricingType: z.enum(PRICING).optional(),
  expiringSoon: z.coerce.boolean().optional(),
  mine: z.coerce.boolean().optional(),
  saved: z.coerce.boolean().optional(),
  status: z.enum(STATUSES).optional(),
});

export const surplusIdParamSchema = z.object({ id: z.string().uuid() });

export const enquireSurplusSchema = z.object({
  message: z.string().trim().min(1).max(2000),
});

export type SurplusListQuery = z.infer<typeof surplusListQuerySchema>;
export type CreateSurplusInput = z.infer<typeof createSurplusSchema>;
export type UpdateSurplusInput = z.infer<typeof updateSurplusSchema>;
