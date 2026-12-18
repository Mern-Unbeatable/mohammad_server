import { PrismaClient, Role, SubscriptionPlan, SubscriptionStatus } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const users = await prisma.user.count();
  const payments = await prisma.payment.count();
  const profiles = await prisma.profile.count();

  const memberSubs = await prisma.subscription.findMany({
    where: { user: { role: Role.USER } },
    select: {
      status: true,
      plan: true,
      planCode: true,
      stripeSubscriptionId: true,
      stripeStatus: true,
      appAccessDetachedFromStripe: true,
      trialDaysTotal: true,
      trialDaysLeft: true,
      user: { select: { email: true } },
    },
  });

  const isBasicFreeAppAccess = (s: (typeof memberSubs)[number]) =>
    s.plan === SubscriptionPlan.FREE && s.status === SubscriptionStatus.TRIAL;

  const membersOnFreeTrialLocal = memberSubs.filter(
    (s) => isBasicFreeAppAccess(s) && !s.stripeSubscriptionId,
  );
  const membersOnFreeDetachedStripe = memberSubs.filter(
    (s) => isBasicFreeAppAccess(s) && s.appAccessDetachedFromStripe && Boolean(s.stripeSubscriptionId),
  );
  const membersWithPaidAppAccess = memberSubs.filter(
    (s) =>
      s.status === SubscriptionStatus.ACTIVE &&
      Boolean(s.stripeSubscriptionId) &&
      !s.appAccessDetachedFromStripe,
  );
  const membersNotOnBasicFree = memberSubs.filter((s) => !isBasicFreeAppAccess(s));

  const suppliers = await prisma.subscription.groupBy({
    by: ["status", "plan"],
    where: { user: { role: Role.SUPPLIER } },
    _count: true,
  });
  const admins = await prisma.subscription.findMany({
    where: { user: { role: Role.ADMIN } },
    select: { status: true, plan: true, user: { select: { email: true } } },
  });

  const expiredMembers = await prisma.subscription.count({
    where: { status: SubscriptionStatus.EXPIRED, user: { role: Role.USER } },
  });

  console.log(
    JSON.stringify(
      {
        totalUsers: users,
        profiles,
        payments,
        memberCount: memberSubs.length,
        membersOnBasicFreeAppAccess: membersOnFreeTrialLocal.length + membersOnFreeDetachedStripe.length,
        membersOnFreeTrialLocal: membersOnFreeTrialLocal.length,
        membersOnFreeDetachedStripe: membersOnFreeDetachedStripe.length,
        membersOnFreeDetachedStripeEmails: membersOnFreeDetachedStripe.map((s) => ({
          email: s.user.email,
          stripe: s.stripeSubscriptionId,
          stripeStatus: s.stripeStatus,
        })),
        membersWithPaidAppAccess: membersWithPaidAppAccess.length,
        membersWithPaidAppAccessEmails: membersWithPaidAppAccess.map((s) => s.user.email),
        membersNotOnBasicFree: membersNotOnBasicFree.map((s) => ({
          email: s.user.email,
          status: s.status,
          plan: s.plan,
          planCode: s.planCode,
          stripe: s.stripeSubscriptionId,
          detached: s.appAccessDetachedFromStripe,
        })),
        expiredMembers,
        suppliers,
        admins,
        sampleFreeTrial: membersOnFreeTrialLocal.slice(0, 3).map((s) => ({
          email: s.user.email,
          trialDaysLeft: s.trialDaysLeft,
          trialDaysTotal: s.trialDaysTotal,
        })),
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
