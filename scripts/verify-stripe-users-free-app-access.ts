import {
  PrismaClient,
  ProfileType,
  Role,
  SubscriptionPlan,
  SubscriptionStatus,
} from "@prisma/client";
import {
  evaluateFeatureAccess,
  DEFAULT_POLICY_CONFIG,
} from "../src/modules/entitlements/entitlementPolicy";
import { FEATURES } from "../src/modules/entitlements/featureCatalog";
import { deriveSubscriptionState } from "../src/modules/user/subscriptions/subscriptionLifecycle";

const prisma = new PrismaClient();
const emails = [
  "omar.dubois@demo.labunity.test",
  "karim.lambert@demo.labunity.test",
  "gangsn490@gmail.com",
  "premium.labs@gmail.com",
  "user.lab@gmail.com",
  "standerd.lab@gmail.com",
];

async function main() {
  const rows = await prisma.subscription.findMany({
    where: { user: { email: { in: emails } } },
    include: {
      user: { select: { email: true, role: true, profileType: true } },
    },
  });
  const payments = await prisma.payment.count({
    where: { user: { email: { in: emails } } },
  });
  const allMembers = await prisma.subscription.count({
    where: {
      user: { role: Role.USER },
      plan: SubscriptionPlan.FREE,
      status: SubscriptionStatus.TRIAL,
    },
  });
  const stillPaidAccess = await prisma.subscription.count({
    where: {
      user: { role: Role.USER },
      status: SubscriptionStatus.ACTIVE,
      appAccessDetachedFromStripe: false,
    },
  });

  const results = rows.map((row) => {
    const derived = deriveSubscriptionState(row);
    const subject = {
      role: row.user.role,
      profileType: row.user.profileType as ProfileType | null,
      subscription: row,
      grants: [],
    };
    const community = evaluateFeatureAccess(
      subject,
      FEATURES.FEED_READ,
      DEFAULT_POLICY_CONFIG,
    );
    const messaging = evaluateFeatureAccess(
      subject,
      FEATURES.MESSAGING_USE,
      DEFAULT_POLICY_CONFIG,
    );
    const marketplace = evaluateFeatureAccess(
      subject,
      FEATURES.MARKETPLACE_BROWSE,
      DEFAULT_POLICY_CONFIG,
    );
    return {
      email: row.user.email,
      plan: row.plan,
      status: row.status,
      planCode: row.planCode,
      amount: row.amount,
      trialDaysLeft: derived.trialDaysLeft,
      isActive: derived.isActive,
      appAccessDetachedFromStripe: row.appAccessDetachedFromStripe,
      stripeCustomerId: row.stripeCustomerId,
      stripeSubscriptionId: row.stripeSubscriptionId,
      stripeStatus: row.stripeStatus,
      entitlements: {
        feed: community,
        messaging,
        marketplace,
      },
      ok:
        row.plan === SubscriptionPlan.FREE &&
        row.status === SubscriptionStatus.TRIAL &&
        row.appAccessDetachedFromStripe === true &&
        Boolean(row.stripeSubscriptionId) &&
        row.stripeStatus === "active" &&
        derived.isActive &&
        community.allowed &&
        community.source === "TRIAL" &&
        messaging.allowed &&
        marketplace.allowed &&
        marketplace.source === "TRIAL",
    };
  });

  console.log(
    JSON.stringify(
      {
        targetsFound: rows.length,
        allOk: results.every((r) => r.ok),
        memberFreeTrials: allMembers,
        membersStillPaidAccess: stillPaidAccess,
        paymentsForTargets: payments,
        results,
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
