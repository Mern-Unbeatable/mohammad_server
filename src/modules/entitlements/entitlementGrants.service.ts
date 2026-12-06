import {
  EntitlementGrantKind,
  ProfileType,
  Role,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { planForSubscription } from "@/modules/user/subscriptions/planCatalogue";
import { BadRequestError, NotFoundError } from "@/shared/errors/AppError";
import {
  BILLING_AUDIT_ACTIONS,
  writeBillingAudit,
} from "@/modules/payments/billingAudit";

export type GrantInput = {
  kind: EntitlementGrantKind;
  reason: string;
  expiresAt?: Date | null;
};

/** Which accounts each grant kind may be issued to. */
function assertEligible(
  kind: EntitlementGrantKind,
  user: { role: Role; profileType: ProfileType },
) {
  if (user.role === Role.ADMIN) {
    throw new BadRequestError("Admins already have full access");
  }
  if (
    kind === EntitlementGrantKind.PROFESSIONAL_FREE &&
    (user.role !== Role.USER || user.profileType !== ProfileType.PROFESSIONAL)
  ) {
    throw new BadRequestError(
      "Professional free access can only be granted to member accounts with the Professional profile type",
    );
  }
  if (kind === EntitlementGrantKind.SUPPLIER_GRANDFATHERED && user.role !== Role.SUPPLIER) {
    throw new BadRequestError("Supplier grandfathering only applies to supplier accounts");
  }
  if (kind === EntitlementGrantKind.MEMBER_GRANDFATHERED && user.role !== Role.USER) {
    throw new BadRequestError("Member grandfathering only applies to member accounts");
  }
}

/** Member subscriptions that still bill (a scheduled cancellation or an overdue payment still counts). */
const BILLED_MEMBER_STATUSES = [
  SubscriptionStatus.ACTIVE,
  SubscriptionStatus.CANCELLED,
  SubscriptionStatus.PAST_DUE,
];

export const entitlementGrantsService = {
  list(userId: string) {
    return prisma.entitlementGrant.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
    });
  },

  /**
   * Issue a grant. An open grant of the same kind is closed first, so each
   * account has at most one open grant per kind.
   */
  async grant(userId: string, input: GrantInput, actorId: string) {
    if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestError("expiresAt must be in the future");
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, profileType: true },
    });
    if (!user) throw new NotFoundError("User not found");
    assertEligible(input.kind, user);

    return prisma.$transaction(async (tx) => {
      const now = new Date();
      const superseded = await tx.entitlementGrant.updateMany({
        where: { userId, kind: input.kind, revokedAt: null },
        data: { revokedAt: now, revokedById: actorId, revokeReason: "Superseded by a new grant" },
      });
      const grant = await tx.entitlementGrant.create({
        data: {
          userId,
          kind: input.kind,
          reason: input.reason,
          expiresAt: input.expiresAt ?? null,
          grantedById: actorId,
        },
      });
      await writeBillingAudit(tx, {
        action: BILLING_AUDIT_ACTIONS.GRANT_CREATED,
        actorId,
        userId,
        details: {
          grantId: grant.id,
          kind: grant.kind,
          reason: grant.reason,
          expiresAt: grant.expiresAt,
          supersededCount: superseded.count,
        },
      });
      return grant;
    });
  },

  async revoke(userId: string, grantId: string, reason: string, actorId: string) {
    const grant = await prisma.entitlementGrant.findFirst({
      where: { id: grantId, userId },
    });
    if (!grant) throw new NotFoundError("Grant not found");
    if (grant.revokedAt) throw new BadRequestError("Grant is already revoked");

    return prisma.$transaction(async (tx) => {
      const revoked = await tx.entitlementGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date(), revokedById: actorId, revokeReason: reason },
      });
      await writeBillingAudit(tx, {
        action: BILLING_AUDIT_ACTIONS.GRANT_REVOKED,
        actorId,
        userId,
        details: { grantId, kind: grant.kind, reason },
      });
      return revoked;
    });
  },

  /**
   * Grandfather every supplier who has no open supplier grant yet. Run before
   * (or while) switching on supplier-plan enforcement so current suppliers
   * keep their access.
   */
  async grandfatherSuppliers(
    input: { reason: string; expiresAt?: Date | null },
    actorId: string,
    client: Pick<typeof prisma, "user" | "entitlementGrant" | "billingAuditLog"> = prisma,
  ) {
    const suppliers = await client.user.findMany({
      where: {
        role: Role.SUPPLIER,
        entitlementGrants: {
          none: {
            kind: EntitlementGrantKind.SUPPLIER_GRANDFATHERED,
            revokedAt: null,
          },
        },
      },
      select: { id: true },
    });
    if (suppliers.length === 0) return { granted: 0 };

    await client.entitlementGrant.createMany({
      data: suppliers.map((supplier) => ({
        userId: supplier.id,
        kind: EntitlementGrantKind.SUPPLIER_GRANDFATHERED,
        reason: input.reason,
        expiresAt: input.expiresAt ?? null,
        grantedById: actorId,
      })),
    });
    await writeBillingAudit(client, {
      action: BILLING_AUDIT_ACTIONS.SUPPLIERS_GRANDFATHERED,
      actorId,
      details: {
        count: suppliers.length,
        reason: input.reason,
        expiresAt: input.expiresAt ?? null,
      },
    });
    return { granted: suppliers.length };
  },

  /**
   * Grandfather every member whose Stripe-billed plan is Basic (monthly or
   * yearly) and who has no open member grant yet. Run when usage limits are
   * first switched on, so existing Basic subscribers keep Standard limits.
   * Trial accounts are not subscribers and are not grandfathered.
   */
  async grandfatherBasicMembers(
    input: { reason: string },
    actorId: string,
    client: Pick<typeof prisma, "subscription" | "entitlementGrant" | "billingAuditLog"> = prisma,
  ) {
    const billed = await client.subscription.findMany({
      where: {
        productFamily: SubscriptionProductFamily.MEMBER,
        stripeSubscriptionId: { not: null },
        status: { in: BILLED_MEMBER_STATUSES },
        user: { role: Role.USER },
      },
      select: { userId: true, planCode: true, plan: true },
    });
    const basic = billed.filter((row) => planForSubscription(row)?.tier === "BASIC");
    const alreadyGranted = new Set(
      (
        await client.entitlementGrant.findMany({
          where: {
            kind: EntitlementGrantKind.MEMBER_GRANDFATHERED,
            revokedAt: null,
            userId: { in: basic.map((row) => row.userId) },
          },
          select: { userId: true },
        })
      ).map((grant) => grant.userId),
    );
    const userIds = basic.map((row) => row.userId).filter((id) => !alreadyGranted.has(id));
    if (userIds.length === 0) return { granted: 0 };

    await client.entitlementGrant.createMany({
      data: userIds.map((userId) => ({
        userId,
        kind: EntitlementGrantKind.MEMBER_GRANDFATHERED,
        reason: input.reason,
        grantedById: actorId,
      })),
    });
    await writeBillingAudit(client, {
      action: BILLING_AUDIT_ACTIONS.MEMBERS_GRANDFATHERED,
      actorId,
      details: { count: userIds.length, reason: input.reason },
    });
    return { granted: userIds.length };
  },
};
