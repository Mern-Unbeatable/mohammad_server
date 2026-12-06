import { Prisma } from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { logger } from "@/config/logger";

export const BILLING_AUDIT_ACTIONS = {
  GRANT_CREATED: "GRANT_CREATED",
  GRANT_REVOKED: "GRANT_REVOKED",
  SUPPLIERS_GRANDFATHERED: "SUPPLIERS_GRANDFATHERED",
  MEMBERS_GRANDFATHERED: "MEMBERS_GRANDFATHERED",
  PLAN_AVAILABILITY_CHANGED: "PLAN_AVAILABILITY_CHANGED",
  POLICY_CHANGED: "POLICY_CHANGED",
  SUBSCRIPTION_RECONCILED: "SUBSCRIPTION_RECONCILED",
  PLAN_CHANGE_REQUESTED: "PLAN_CHANGE_REQUESTED",
  SUBSCRIPTION_RESUMED: "SUBSCRIPTION_RESUMED",
  DUPLICATE_STRIPE_SUBSCRIPTION: "DUPLICATE_STRIPE_SUBSCRIPTION",
  STRIPE_CUSTOMER_MISMATCH: "STRIPE_CUSTOMER_MISMATCH",
} as const;

export type BillingAuditAction =
  (typeof BILLING_AUDIT_ACTIONS)[keyof typeof BILLING_AUDIT_ACTIONS];

type AuditEntry = {
  action: BillingAuditAction;
  actorId?: string | null;
  userId?: string | null;
  details?: Record<string, unknown>;
};

/** Any Prisma client or transaction (the shared client is extended, so typed structurally). */
type AuditClient = {
  billingAuditLog: {
    create: (args: { data: Prisma.BillingAuditLogUncheckedCreateInput }) => PromiseLike<unknown>;
  };
};

const toData = (entry: AuditEntry) => ({
  action: entry.action,
  actorId: entry.actorId ?? null,
  userId: entry.userId ?? null,
  details: (entry.details ?? {}) as Prisma.InputJsonValue,
});

/** Write an audit row inside an existing transaction (fails the transaction on error). */
export const writeBillingAudit = (client: AuditClient, entry: AuditEntry) =>
  client.billingAuditLog.create({ data: toData(entry) });

/**
 * Best-effort audit for system events (webhooks, reconciliation). A failed
 * audit write must never fail the billing operation it describes.
 */
export async function recordBillingAudit(entry: AuditEntry) {
  try {
    await prisma.billingAuditLog.create({ data: toData(entry) });
  } catch (err) {
    logger.error({ err, action: entry.action, userId: entry.userId }, "Billing audit write failed");
  }
}
