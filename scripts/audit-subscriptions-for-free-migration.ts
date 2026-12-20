/**
 * Read-only pre-migration audit: users + subscription distribution.
 * Usage: npx tsx scripts/audit-subscriptions-for-free-migration.ts
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const totalUsers = await prisma.user.count();
  const byRole = await prisma.user.groupBy({ by: ["role"], _count: true });
  const withSub = await prisma.subscription.count();
  const withoutSub = totalUsers - withSub;
  const byStatus = await prisma.subscription.groupBy({ by: ["status"], _count: true });
  const byPlan = await prisma.subscription.groupBy({ by: ["plan"], _count: true });
  const byFamily = await prisma.subscription.groupBy({
    by: ["productFamily"],
    _count: true,
  });
  const byPlanCode = await prisma.subscription.groupBy({
    by: ["planCode"],
    _count: true,
  });

  const stripeLinked = await prisma.subscription.count({
    where: { stripeSubscriptionId: { not: null } },
  });

  const stripeConflictCandidates = await prisma.subscription.findMany({
    where: {
      stripeSubscriptionId: { not: null },
      status: { in: ["ACTIVE", "PAST_DUE", "CANCELLED", "TRIAL"] },
    },
    select: {
      id: true,
      userId: true,
      status: true,
      plan: true,
      planCode: true,
      stripeSubscriptionId: true,
      stripeStatus: true,
      stripeCustomerId: true,
      cancelAtPeriodEnd: true,
      renewalDate: true,
      productFamily: true,
      user: { select: { email: true, role: true } },
    },
    orderBy: { status: "asc" },
  });

  const alreadyFreeTrial = await prisma.subscription.count({
    where: { plan: "FREE", status: "TRIAL", stripeSubscriptionId: null },
  });

  const activeGrants = await prisma.entitlementGrant.groupBy({
    by: ["kind"],
    _count: true,
    where: { revokedAt: null },
  });

  const paymentCount = await prisma.payment.count();

  const membersMissingSub = await prisma.user.findMany({
    where: { role: "USER", subscription: null },
    select: { id: true, email: true },
    take: 100,
  });

  const suppliersMissingSub = await prisma.user.findMany({
    where: { role: "SUPPLIER", subscription: null },
    select: { id: true, email: true },
    take: 50,
  });

  console.log(
    JSON.stringify(
      {
        totalUsers,
        byRole,
        withSub,
        withoutSub,
        byStatus,
        byPlan,
        byFamily,
        byPlanCode,
        stripeLinked,
        stripeConflictCount: stripeConflictCandidates.length,
        stripeConflictCandidates,
        alreadyFreeTrial,
        activeGrants,
        paymentCount,
        membersMissingSubCount: membersMissingSub.length,
        membersMissingSub,
        suppliersMissingSubCount: suppliersMissingSub.length,
        suppliersMissingSub,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
