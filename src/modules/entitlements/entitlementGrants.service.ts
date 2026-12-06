import { EntitlementGrantKind, ProfileType, Role } from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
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
}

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
};
