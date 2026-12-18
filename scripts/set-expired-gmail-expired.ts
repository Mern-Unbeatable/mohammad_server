/**
 * Set application subscription status to EXPIRED for expired@gmail.com only.
 * Does not call Stripe. Does not touch other users or non-subscription tables.
 *
 * Usage:
 *   npx tsx scripts/set-expired-gmail-expired.ts           # dry-run
 *   npx tsx scripts/set-expired-gmail-expired.ts --execute
 */
import { PrismaClient, Role, SubscriptionStatus } from "@prisma/client";
import {
  DEFAULT_POLICY_CONFIG,
  evaluateFeatureAccess,
} from "../src/modules/entitlements/entitlementPolicy";
import { FEATURES } from "../src/modules/entitlements/featureCatalog";
import { deriveSubscriptionState } from "../src/modules/user/subscriptions/subscriptionLifecycle";

const prisma = new PrismaClient();
const EXECUTE = process.argv.includes("--execute");
const EMAIL = "expired@gmail.com";

async function main() {
  const user = await prisma.user.findUnique({
    where: { email: EMAIL },
    include: { subscription: true, profile: { select: { id: true } } },
  });
  if (!user) throw new Error(`User not found: ${EMAIL}`);
  if (!user.subscription) throw new Error(`No subscription for ${EMAIL}`);
  if (user.role !== Role.USER) throw new Error(`Refusing non-USER role: ${user.role}`);

  const before = { ...user.subscription };
  const paymentsBefore = await prisma.payment.count({ where: { userId: user.id } });
  const otherActiveOrTrial = await prisma.subscription.count({
    where: {
      userId: { not: user.id },
      status: { in: [SubscriptionStatus.TRIAL, SubscriptionStatus.ACTIVE] },
    },
  });

  // Lapsed local trial: EXPIRED + trialDaysLeft 0.
  // Keep plan, Stripe ids, startDate, amounts, and other billing fields intact.
  const patch = {
    status: SubscriptionStatus.EXPIRED,
    trialDaysLeft: 0,
  };

  console.log(
    JSON.stringify(
      {
        mode: EXECUTE ? "EXECUTE" : "DRY_RUN",
        email: EMAIL,
        userId: user.id,
        before: {
          plan: before.plan,
          status: before.status,
          planCode: before.planCode,
          amount: before.amount,
          trialDaysLeft: before.trialDaysLeft,
          trialDaysTotal: before.trialDaysTotal,
          renewalDate: before.renewalDate,
          stripeSubscriptionId: before.stripeSubscriptionId,
          stripeStatus: before.stripeStatus,
          appAccessDetachedFromStripe: before.appAccessDetachedFromStripe,
        },
        patch,
        paymentsBefore,
        otherUsersTrialOrActiveBefore: otherActiveOrTrial,
      },
      null,
      2,
    ),
  );

  if (!EXECUTE) {
    console.log("\nDry-run only. Re-run with --execute to apply.");
    return;
  }

  const after = await prisma.subscription.update({
    where: { id: before.id },
    data: patch,
  });

  const derived = deriveSubscriptionState(after);
  const subject = {
    role: user.role,
    profileType: user.profileType,
    subscription: after,
    grants: [],
  };
  const feed = evaluateFeatureAccess(subject, FEATURES.FEED_READ, DEFAULT_POLICY_CONFIG);
  const messaging = evaluateFeatureAccess(subject, FEATURES.MESSAGING_USE, DEFAULT_POLICY_CONFIG);
  const contacts = evaluateFeatureAccess(subject, FEATURES.CONTACTS_MANAGE, DEFAULT_POLICY_CONFIG);
  const marketplace = evaluateFeatureAccess(
    subject,
    FEATURES.MARKETPLACE_BROWSE,
    DEFAULT_POLICY_CONFIG,
  );
  const recruitment = evaluateFeatureAccess(
    subject,
    FEATURES.RECRUITMENT_POST,
    DEFAULT_POLICY_CONFIG,
  );

  const paymentsAfter = await prisma.payment.count({ where: { userId: user.id } });
  const otherAfter = await prisma.subscription.count({
    where: {
      userId: { not: user.id },
      status: { in: [SubscriptionStatus.TRIAL, SubscriptionStatus.ACTIVE] },
    },
  });
  const profileStill = await prisma.profile.count({ where: { userId: user.id } });
  const userStill = await prisma.user.findUnique({
    where: { id: user.id },
    select: { id: true, email: true, role: true, status: true },
  });

  console.log(
    JSON.stringify(
      {
        after: {
          plan: after.plan,
          status: after.status,
          planCode: after.planCode,
          amount: after.amount,
          trialDaysLeft: after.trialDaysLeft,
          trialDaysTotal: after.trialDaysTotal,
          renewalDate: after.renewalDate,
          stripeSubscriptionId: after.stripeSubscriptionId,
          stripeStatus: after.stripeStatus,
          appAccessDetachedFromStripe: after.appAccessDetachedFromStripe,
        },
        derived: {
          status: derived.status,
          isActive: derived.isActive,
          trialDaysLeft: derived.trialDaysLeft,
        },
        entitlements: { feed, messaging, contacts, marketplace, recruitment },
        isolation: {
          paymentsBefore,
          paymentsAfter,
          otherUsersTrialOrActiveBefore: otherActiveOrTrial,
          otherUsersTrialOrActiveAfter: otherAfter,
          userUnchanged: userStill,
          profileCount: profileStill,
        },
        ok:
          after.status === SubscriptionStatus.EXPIRED &&
          derived.status === SubscriptionStatus.EXPIRED &&
          derived.isActive === false &&
          feed.allowed === true &&
          feed.source === "COMMUNITY_BASE" &&
          messaging.allowed === true &&
          contacts.allowed === true &&
          marketplace.allowed === false &&
          recruitment.allowed === false &&
          paymentsBefore === paymentsAfter &&
          otherActiveOrTrial === otherAfter,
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
